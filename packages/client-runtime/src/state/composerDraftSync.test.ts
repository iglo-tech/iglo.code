import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type {
  ComposerDraft,
  ComposerDraftItem,
  ComposerDraftsEvent,
  ComposerNewChat,
} from "@t3tools/contracts/composerDraft";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  type ComposerDraftContent,
  reconcileComposerDraft,
  startComposerDraftSync,
} from "./composerDraftSync.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const environmentId = EnvironmentId.make("laptop");
const threadId = ThreadId.make("thread-1");
const key = `${environmentId}:${threadId}`;
const chatIn = (projectId: string, runtimeMode?: ComposerNewChat["runtimeMode"]) => ({
  projectId: ProjectId.make(projectId),
  ...(runtimeMode ? { runtimeMode } : {}),
});

const plain = (text: string): ComposerDraftContent => ({ text, items: [] });
const file = (name: string, attachmentId?: string): ComposerDraftItem => ({
  contextId: ComposerContextId.make(`file_${name}`),
  kind: "file",
  label: name,
  version: attachmentId ?? "",
  ...(attachmentId ? { attachmentId } : {}),
  data: {},
});

describe("reconcileComposerDraft", () => {
  const base = { text: "fix", revision: 1, items: {} };
  it.each([
    ["shows what another device typed", "fix", "fix the bug", "fix the bug"],
    ["clears a draft another device sent", "fix", "", ""],
    ["keeps typing on after another device sent it", "fix the", "", "fix the"],
    ["keeps both sides of a conflict", "fix a", "fix b", "fix b\n\nfix a"],
    ["joins edits in different places", "please fix", "fix it", "please fix it"],
    ["keeps both versions of a word changed twice", "prefix", "fixes", "fixes\n\nprefix"],
    ["keeps an edit when only the settings changed elsewhere", "fax", "fix", "fax"],
  ])("%s", (_name, local, text, expected) => {
    const remote = { ...plain(text), revision: 2 };
    expect(reconcileComposerDraft({ local: plain(local), base, remote })).toEqual({
      local: plain(expected),
      base: { text, revision: 2, items: {} },
    });
  });

  it("merges items by id: additions stay, removals stay, and a finished upload arrives", () => {
    const chip = (name: string) => formatComposerContextReference(file(name));
    const agreed = {
      text: `${chip("kept")} ${chip("dropped")} fix`,
      revision: 1,
      items: { file_kept: "", file_dropped: "pending-d" },
    };
    const kept = file("kept", "pending-k");
    const next = reconcileComposerDraft({
      local: {
        text: `${chip("kept")} ${chip("dropped")} ${chip("here")} fix`,
        items: [file("kept"), file("dropped", "pending-d"), file("here")],
      },
      base: agreed,
      remote: {
        text: `${chip("kept")} ${chip("there")} fix`,
        revision: 2,
        items: [kept, file("there", "pending-t")],
      },
    }).local;
    expect(next.items).toEqual([kept, file("there", "pending-t"), file("here")]);
    expect(next.text).toContain("fix");
    expect(
      collectComposerContextReferences(next.text)
        .map(({ contextId }) => contextId)
        .sort(),
    ).toEqual(["file_here", "file_kept", "file_there"]);
  });

  it("keeps a finished upload when this device forgot what it last agreed on", () => {
    const uploaded = file("notes", "pending-n");
    const merged = reconcileComposerDraft({
      local: { text: "a", items: [file("notes")] },
      base: { text: "", revision: 0, items: {} },
      remote: { text: "a", revision: 3, items: [uploaded] },
    });
    expect(merged.local.items).toEqual([uploaded]);
  });

  it("sees another draft under a revision reused by a restored backup", () => {
    const remote = { ...plain("other"), revision: base.revision };
    const settle = (local: string) =>
      reconcileComposerDraft({ local: plain(local), base, remote }).local.text;
    expect(settle("fix")).toBe("other");
    expect(settle("fax")).toBe("other\n\nfax");
  });

  it("keeps the newer text when a restored backup brings back an older draft", () => {
    const local = plain("fix the bug");
    const newer = { text: local.text, revision: 5, items: {} };
    const remote = { ...plain("fix"), revision: 1 };
    expect(reconcileComposerDraft({ local, base: newer, remote })).toEqual({
      local,
      base: { text: "fix", revision: 1, items: {} },
    });
    const typedSince = { ...plain("write the docs"), revision: 2 };
    expect(reconcileComposerDraft({ local, base: newer, remote: typedSince }).local.text).toBe(
      "write the docs\n\nfix the bug",
    );
  });
});

/** A device whose drafts and last sync were read from disk, connected to a server it can drive. */
async function openDevice(
  drafts: Record<string, string | null>,
  saved: Record<
    string,
    { text: string; revision: number; unanswered?: Readonly<Record<string, string>> }
  >,
  newChat?: ComposerNewChat,
) {
  vi.useFakeTimers();
  const registry = AtomRegistry.make();
  const draftsAtom = Atom.make<Record<string, ComposerDraftContent | null>>(
    Object.fromEntries(
      Object.entries(drafts).map(([id, text]) => [id, text === null ? null : plain(text)]),
    ),
  ).pipe(Atom.keepAlive);
  const newChatsAtom = Atom.make<Record<string, ComposerNewChat>>(
    newChat ? { [key]: newChat } : {},
  ).pipe(Atom.keepAlive);
  const events = Atom.make<AsyncResult.AsyncResult<ComposerDraftsEvent>>(
    AsyncResult.initial(),
  ).pipe(Atom.keepAlive);
  const catalogOf = (...entries: Array<[EnvironmentId, { enabled: boolean }]>) =>
    ({ isReady: true, entries: new Map(entries) }) as unknown as EnvironmentCatalogState;
  const catalogValueAtom = Atom.make(catalogOf([environmentId, { enabled: true }])).pipe(
    Atom.keepAlive,
  );
  const writes: Array<{ readonly text: string }> = [];
  const saves: Array<string> = [];
  let busy = false;
  const { text: savedText = "", revision: savedRevision = 0 } = saved[key] ?? {};
  let server: ComposerDraft = { threadId, text: savedText, revision: savedRevision };
  const landedWrites = new Map<string, number>();
  let reply = Promise.withResolvers<void>();
  const sync = startComposerDraftSync({
    registry,
    atoms: {
      changes: () => events as never,
      write: {
        label: "write",
        run: (_registry, { input }) =>
          Effect.suspend(() => {
            const { writeId = "", unanswered = [], ...write } = input;
            writes.push(write);
            const landed = unanswered
              .map((id) => ({ writeId: id, revision: landedWrites.get(id) ?? 0 }))
              .find(({ revision }) => revision > input.baseRevision);
            const applied = (landed?.revision ?? input.baseRevision) === server.revision;
            if (applied) {
              server = {
                ...server,
                text: input.text,
                ...(input.items ? { items: input.items as ReadonlyArray<ComposerDraftItem> } : {}),
                revision: server.revision + 1,
              };
              landedWrites.set(writeId, server.revision);
            }
            return Effect.promise(() => reply.promise).pipe(
              Effect.as({ applied, draft: server, ...(!applied && landed ? { landed } : {}) }),
            );
          }),
      },
    },
    catalogValueAtom,
    draftsAtom,
    newChatsAtom,
    apply: (_thread, draft, remoteChat) => {
      registry.update(draftsAtom, (current) => ({ ...current, [key]: draft }));
      if (remoteChat) {
        registry.update(newChatsAtom, ({ [key]: local }) => ({
          [key]: local ? { ...local, projectId: remoteChat.projectId } : remoteChat,
        }));
      }
    },
    busy: () => busy,
    load: async () => JSON.stringify(saved),
    save: (text) => saves.push(text),
  });
  await vi.advanceTimersByTimeAsync(0);
  return {
    sync,
    writes,
    serverText: () => server.text,
    draft: () => registry.get(draftsAtom)[key],
    text: () => registry.get(draftsAtom)[key]?.text,
    type: (text: string) =>
      registry.update(draftsAtom, (all) => ({
        ...all,
        [key]: { text, items: all[key]?.items ?? [] },
      })),
    attach: (...items: ReadonlyArray<ComposerDraftItem>) =>
      registry.update(draftsAtom, (all) => ({
        ...all,
        [key]: { text: all[key]?.text ?? "", items },
      })),
    newChat: () => registry.get(newChatsAtom)[key],
    setNewChat: (next: ComposerNewChat) => registry.set(newChatsAtom, { [key]: next }),
    saves,
    answerWrites: () => reply.resolve(),
    loseReply: () => {
      reply.reject(new Error("disconnected"));
      reply = Promise.withResolvers();
      reply.resolve();
    },
    setBusy: (next: boolean) => {
      busy = next;
    },
    /** Another device's draft reaches the server, past this one's writes. */
    setServer: (text: string, landed: ReadonlyArray<string> = []) => {
      for (const id of landed) landedWrites.set(id, server.revision + 1);
      server = { threadId, text, revision: server.revision + 2 };
      return server;
    },
    restore: (text: string, revision: number) => {
      server = { threadId, text, revision };
    },
    setCatalog: (...entries: Parameters<typeof catalogOf>) =>
      registry.set(catalogValueAtom, catalogOf(...entries)),
    receive: (event: ComposerDraftsEvent) => registry.set(events, AsyncResult.success(event)),
    [Symbol.dispose]: () => {
      sync.dispose();
      vi.useRealTimers();
    },
  };
}

describe("startComposerDraftSync", () => {
  it("drops a draft sent elsewhere while this device was closed", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 4 } });
    device.receive({ snapshot: true, drafts: [] });
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.writes).toEqual([]);
  });

  it("a message sent while its draft is still saving does not come back", async () => {
    using device = await openDevice({}, {});
    device.receive({ snapshot: true, drafts: [] });
    device.type("f");
    device.type("fix");
    device.sync.flush();
    device.type("");
    device.answerWrites();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.writes).toEqual([
      { threadId, text: "fix", baseRevision: 0 },
      { threadId, text: "", baseRevision: 1 },
    ]);
  });

  it("a message sent while a save loses its reply is cleared on the server too", async () => {
    const old = { text: "old", revision: 1 };
    using device = await openDevice({ [key]: "old" }, { [key]: old });
    device.receive({ snapshot: true, drafts: [{ threadId, ...old }] });
    device.type("fix");
    device.sync.flush();
    device.type("");
    await vi.runAllTimersAsync();
    device.loseReply();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
    expect(device.serverText()).toBe("");
  });

  it("a message sent before its save was answered stays sent after a restart", async () => {
    let saved = "";
    {
      using device = await openDevice({}, {});
      device.receive({ snapshot: true, drafts: [] });
      device.type("fix");
      device.sync.flush();
      device.type("");
      device.sync.flush();
      saved = device.saves.at(-1) ?? "";
    }
    using device = await openDevice({}, JSON.parse(saved));
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(device.text() ?? "").toBe("");
    expect(device.writes).toEqual([{ threadId, text: "", baseRevision: 0 }]);
  });

  const lostReply = { text: "", revision: 0, unanswered: { lost: "fix" } };

  it("a draft sent elsewhere does not come back from a device that missed its save's reply", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: lostReply });
    device.setServer("", ["lost"]);
    device.receive({ snapshot: true, drafts: [] });
    device.answerWrites();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("");
  });

  it("keeps text whose save never arrived, even if another draft was sent meanwhile", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: lostReply });
    device.setServer("");
    device.receive({ snapshot: true, drafts: [] });
    device.answerWrites();
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("fix");
    expect(device.writes.at(-1)).toEqual({ threadId, text: "fix", baseRevision: 2 });
  });

  it("text received just before a crash stays gone once it is sent elsewhere", async () => {
    using device = await openDevice({}, {});
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(device.saves.at(-1)!)[key]).toEqual({
      text: "fix",
      revision: 1,
      items: {},
    });
  });

  it.each([
    ["was read before this device's last save", 2, "fix the bug"],
    ["comes from a restored backup", 1, "fix it\n\nfix the bug"],
  ])("asks the server about an older draft in a snapshot, which %s", async (_, agreed, shown) => {
    const saved = { text: "fix the bug", revision: 2 };
    using device = await openDevice({ [key]: saved.text }, { [key]: saved });
    device.answerWrites();
    if (agreed === 1) device.restore("fix it", 1);
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix it", revision: 1 }] });
    await vi.runAllTimersAsync();
    expect([device.text(), device.serverText()]).toEqual([shown, shown]);
  });

  it("waits for a pause in typing even when a save is answered, and records the save first", async () => {
    using device = await openDevice({}, {});
    device.receive({ snapshot: true, drafts: [] });
    device.type("f");
    await vi.advanceTimersByTimeAsync(500);
    expect(Object.values(JSON.parse(device.saves.at(-1)!)[key].unanswered)).toEqual([
      { text: "f", items: {} },
    ]);
    device.type("fi");
    device.answerWrites();
    await vi.advanceTimersByTimeAsync(400);
    device.type("fix");
    await vi.advanceTimersByTimeAsync(400);
    expect(device.writes.map(({ text }) => text)).toEqual(["f"]);
    await vi.runAllTimersAsync();
    expect(device.writes.map(({ text }) => text)).toEqual(["f", "fix"]);
  });

  it("waits for typing, composition and dictation to end before it changes the text", async () => {
    const saved = { text: "fix", revision: 1 };
    using device = await openDevice({ [key]: "fix" }, { [key]: saved });
    device.answerWrites();
    device.receive({ snapshot: true, drafts: [{ threadId, ...saved }] });
    device.type("fix a");
    const other = device.setServer("fix b");
    device.receive({ snapshot: false, drafts: [other] });
    expect(device.text()).toBe("fix a");
    device.setBusy(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect([device.text(), device.writes]).toEqual(["fix a", []]);
    device.setBusy(false);
    await vi.runAllTimersAsync();
    expect(device.text()).toBe("fix b\n\nfix a");
    expect(device.writes).toEqual([
      { threadId, text: "fix b\n\nfix a", baseRevision: other.revision },
    ]);
  });

  it("forgets a removed environment's drafts, even disabled or still saving", async () => {
    using saving = await openDevice({}, {});
    saving.receive({ snapshot: true, drafts: [] });
    saving.type("fix");
    saving.sync.flush();
    saving.setCatalog();
    saving.answerWrites();
    await vi.runAllTimersAsync();
    expect(saving.saves.at(-1)).toBe("{}");

    using disabled = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 1 } });
    disabled.setCatalog([environmentId, { enabled: false }]);
    disabled.setCatalog();
    expect(disabled.saves.at(-1)).toBe("{}");
  });

  it("leaves a draft that stays on this device alone until it is sent", async () => {
    const saved = { [key]: { text: "fix", revision: 1 } };
    using device = await openDevice({ [key]: null }, saved);
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    device.receive({ snapshot: false, drafts: [{ threadId, text: "other", revision: 2 }] });
    await vi.runAllTimersAsync();
    expect(device.draft()).toBeNull();
    expect(device.writes).toEqual([]);
  });

  it("sends what a draft holds once, and only to a server that keeps it", async () => {
    using device = await openDevice({}, {});
    device.answerWrites();
    device.receive({ snapshot: true, drafts: [] });
    const notes = file("notes", "pending-n");
    device.attach(notes);
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([]);
    device.receive({ snapshot: true, drafts: [], keepsItems: true });
    await vi.runAllTimersAsync();
    device.type("read this");
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([
      { threadId, text: "", items: [notes], baseRevision: 0 },
      { threadId, text: "read this", baseRevision: 1 },
    ]);
    device.receive({ snapshot: true, drafts: [] });
    await vi.runAllTimersAsync();
    expect(device.draft()).toEqual({ text: "read this", items: [notes] });
  });

  it("signing out of an environment does not clear its drafts on the server", async () => {
    using device = await openDevice({ [key]: "fix" }, { [key]: { text: "fix", revision: 1 } });
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 1 }] });
    const resume = device.sync.release([environmentId]);
    device.type("");
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([]);
    resume();
    expect(device.text()).toBe("fix");
  });

  it("shows a new chat typed on another device and says what it starts with", async () => {
    using device = await openDevice({}, {});
    const newChat = chatIn("app", "approval-required");
    device.receive({ snapshot: true, drafts: [{ threadId, text: "fix", revision: 3, newChat }] });
    await vi.runAllTimersAsync();
    expect([device.text(), device.newChat()]).toEqual(["fix", newChat]);
    expect(device.writes).toEqual([]);
  });

  it("saves a setting picked after the text was", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice({ [key]: "fix" }, { [key]: saved }, chatIn("app"));
    device.receive({
      snapshot: true,
      drafts: [{ threadId, ...saved, newChat: chatIn("app") }],
    });
    device.answerWrites();
    const newChat = chatIn("app", "approval-required");
    device.setNewChat(newChat);
    await vi.runAllTimersAsync();
    expect(device.writes).toEqual([{ threadId, text: "fix", baseRevision: 3, newChat }]);
  });

  it("follows a new chat to another project but keeps its own settings, without echoing", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice(
      { [key]: "fix" },
      { [key]: saved },
      chatIn("app", "full-access"),
    );
    device.receive({
      snapshot: true,
      drafts: [{ threadId, ...saved, newChat: chatIn("app", "full-access") }],
    });
    device.receive({
      snapshot: false,
      drafts: [
        { threadId, text: "fix", revision: 4, newChat: chatIn("docs", "approval-required") },
      ],
    });
    await vi.runAllTimersAsync();
    expect(device.newChat()).toEqual(chatIn("docs", "full-access"));
    expect(device.writes).toEqual([]);
  });

  it("keeps a project picked here when another device edits the text meanwhile", async () => {
    const saved = { text: "fix", revision: 3 };
    using device = await openDevice({ [key]: "fix" }, { [key]: saved }, chatIn("app"));
    device.receive({ snapshot: true, drafts: [{ threadId, ...saved, newChat: chatIn("app") }] });
    device.setNewChat(chatIn("docs"));
    device.receive({
      snapshot: false,
      drafts: [{ threadId, text: "fix the bug", revision: 4, newChat: chatIn("app") }],
    });
    await vi.runAllTimersAsync();
    expect([device.text(), device.newChat()]).toEqual(["fix the bug", chatIn("docs")]);
    expect(device.writes).toEqual([
      { threadId, text: "fix the bug", baseRevision: 4, newChat: chatIn("docs") },
    ]);
  });
});
