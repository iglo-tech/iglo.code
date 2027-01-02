import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_DRAFT_MAX_LENGTH,
  type ComposerDraft,
  type ComposerDraftsEvent,
  type ComposerNewChat,
} from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { parseScopedThreadKey, scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "./runtime.ts";

const SYNC_DELAY_MS = 500;

const SyncedDraft = Schema.Struct({ text: Schema.String, revision: Schema.Int });
type SyncedDraft = typeof SyncedDraft.Type;
const NO_DRAFT: SyncedDraft = { text: "", revision: 0 };

const SavedDraft = Schema.Struct({
  ...SyncedDraft.fields,
  /** Text by write id. */
  unanswered: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const SyncedDrafts = Schema.fromJsonString(Schema.Record(Schema.String, SavedDraft));
const decodeSyncedDrafts = Schema.decodeUnknownOption(SyncedDrafts);
const encodeSyncedDrafts = Schema.encodeSync(SyncedDrafts);

const newWriteId = () =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** The one stretch of `base` that `text` replaces. */
function editOf(base: string, text: string) {
  const limit = Math.min(base.length, text.length);
  let start = 0;
  while (start < limit && base[start] === text[start]) start++;
  let kept = 0;
  while (kept < limit - start && base.at(-1 - kept) === text.at(-1 - kept)) kept++;
  return { start, end: base.length - kept, text: text.slice(start, text.length - kept) };
}

/**
 * Both edits of `base` in one text, or null when they touch the same place. Without a whole word
 * left between them they are two messages that share a few letters, not two edits of one.
 */
function mergeEdits(base: string, one: string, other: string): string | null {
  const edits = [editOf(base, one), editOf(base, other)];
  const [first, second] = edits.sort((a, b) => a.start - b.start) as [
    ReturnType<typeof editOf>,
    ReturnType<typeof editOf>,
  ];
  if (first.end >= second.start) return null;
  const before = base.slice(0, first.start) + first.text;
  const between = base.slice(first.end, second.start);
  const after = second.text + base.slice(second.end);
  const seams = `${before.at(-1) ?? " "}${between}${after[0] ?? " "}`;
  return /\s\S+\s/.test(seams) ? before + between + after : null;
}

/** Settles this device's text with the server's. `base` is what the two last agreed on. */
export function reconcileComposerDraft(input: {
  readonly local: string;
  readonly base: SyncedDraft;
  readonly remote: SyncedDraft;
}): { readonly local: string; readonly base: SyncedDraft } {
  const { local, base, remote } = input;
  // The same text under a new revision: another device changed only what the new chat starts with.
  // Another text under the same revision: the server was restored from a backup and counts again.
  if (remote.text === base.text) {
    return { local, base: remote.revision === base.revision ? base : remote };
  }
  // After a restore the server's text can be older than this device's or typed since, so keep
  // both. A missing draft is a clear.
  const restored = remote.revision < base.revision && remote.text !== "";
  if (local === base.text && !restored) return { local: remote.text, base: remote };
  if (local.includes(remote.text)) return { local, base: remote };
  if (remote.text.includes(local)) return { local: remote.text, base: remote };
  const merged = restored ? null : mergeEdits(base.text, remote.text, local);
  return { local: merged ?? `${remote.text}\n\n${local}`, base: remote };
}

export function createComposerDraftAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    changes: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:composer-drafts:changes",
      tag: WS_METHODS.composerDraftsSubscribe,
      idleTtlMs: 0,
      // Stream atoms publish only the last value per chunk; every change must arrive.
      transform: (stream) => stream.pipe(Stream.rechunk(1)),
    }),
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:composer-drafts:write",
      tag: WS_METHODS.composerDraftsWrite,
    }),
  };
}

type ComposerDraftAtoms = ReturnType<typeof createComposerDraftAtoms>;

export interface ComposerDraftSync {
  /** Sends pending edits now, for an app about to lose its timers. */
  readonly flush: () => void;
  /**
   * Stops syncing environments whose drafts are about to leave this device, so that is no clear.
   * Returns how to pick them up again if the environments stay after all. What was last agreed is
   * forgotten either way: a draft already archived would otherwise read as cleared.
   */
  readonly release: (environmentIds: Iterable<EnvironmentId>) => () => void;
  readonly dispose: () => void;
}

/** Keeps each thread's unsent text the same on every client connected to the thread's server. */
export function startComposerDraftSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atoms: Pick<ComposerDraftAtoms, "changes"> & {
    readonly write: Pick<ComposerDraftAtoms["write"], "label" | "run">;
  };
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** Unsent text by scoped thread key; null for a draft holding more than text, which stays put. */
  readonly draftsAtom: Atom.Atom<Readonly<Record<string, string | null>>>;
  /**
   * What each unsent new chat starts with, by scoped key of the thread it will create. Its text is
   * in `draftsAtom` under the same key.
   */
  readonly newChatsAtom: Atom.Atom<Readonly<Record<string, ComposerNewChat>>>;
  /**
   * Shows the text as the thread's draft. With `newChat` the thread does not exist yet: open an
   * unsent new chat for it, or if this device has one, move it to that project and leave the
   * other settings as they are here. Without it, no unsent new chat is left for the thread.
   */
  readonly apply: (thread: ScopedThreadRef, text: string, newChat?: ComposerNewChat) => void;
  /** Whether changing the thread's text now would interrupt the user; asked again until it is not. */
  readonly busy?: (thread: ScopedThreadRef) => boolean;
  /** Resolves with the last `save` once this device's drafts are in `draftsAtom`. */
  readonly load: () => Promise<string | null | undefined>;
  /** Must wait for `draftsAtom` to be saved: a base newer than its draft reads as an edit. */
  readonly save: (saved: string) => unknown;
}): ComposerDraftSync {
  const { registry } = input;
  const bases = new Map<string, SyncedDraft>();
  const remotes = new Map<string, SyncedDraft & Pick<ComposerDraft, "newChat">>();
  /** New chats whose settings were changed on this device since the server last took them. */
  const chatEdits = new Set<string>();
  let applying = false;
  /** Writes the server may have saved without this device hearing of it: text by write id. */
  const unanswered = new Map<string, Map<string, string>>();
  /** Drafts a snapshot showed older than agreed: read before this device's last save, or restored. */
  const doubtful = new Set<string>();
  const writing = new Map<string, symbol>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const subscriptions = new Map<EnvironmentId, () => void>();
  /** Environments whose snapshot arrived. An older server never sends one. */
  const live = new Set<EnvironmentId>();
  const released = new Set<EnvironmentId>();
  let catalogIds: ReadonlySet<EnvironmentId> = new Set();
  const stops: Array<() => void> = [];
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const read = (key: string) => {
    const { [key]: text = "" } = registry.get(input.draftsAtom);
    if (text === null || text.length > COMPOSER_DRAFT_MAX_LENGTH) return null;
    return collectComposerContextReferences(text).length > 0 ? null : text;
  };

  const newChatOf = (key: string) => registry.get(input.newChatsAtom)[key];

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const saved: Record<string, typeof SavedDraft.Type> = {};
    for (const [key, base] of bases) if (base.text !== "") saved[key] = base;
    for (const [key, texts] of unanswered) {
      saved[key] = { ...(bases.get(key) ?? NO_DRAFT), unanswered: Object.fromEntries(texts) };
    }
    input.save(encodeSyncedDrafts(saved));
  };

  let saving: Promise<void> | undefined;
  /** One save for all drafts that sync together, such as every old draft after an upgrade. */
  const saveTogether = () =>
    (saving ??= Promise.resolve().then(() => {
      saving = undefined;
      save();
    }));

  const saveSoon = () => {
    // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
    saveTimer ??= setTimeout(save, SYNC_DELAY_MS);
  };

  const setBase = (key: string, base: SyncedDraft) => {
    if (bases.get(key) === base) return;
    bases.set(key, base);
    saveSoon();
  };

  const syncSoon = (key: string, delay = SYNC_DELAY_MS) => {
    clearTimeout(timers.get(key));
    timers.set(
      key,
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
      setTimeout(() => sync(key), delay),
    );
  };

  const sync = (key: string) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
    const ref = parseScopedThreadKey(key);
    if (ref === null || !live.has(ref.environmentId) || writing.has(key)) return;
    const local = read(key);
    if (local === null) return;
    const base = bases.get(key) ?? NO_DRAFT;
    // Until the server says whether it saved a write whose reply was lost, its draft can look
    // like another device's, and one sent since would come back from here.
    // It also knows whether a doubtful draft is real: it refuses this write if so.
    if (doubtful.delete(key) || unanswered.has(key)) {
      return void write(key, ref, local, base.revision);
    }
    const remote = remotes.get(key);
    const next = reconcileComposerDraft({ local, base, remote: remote ?? base });
    const localChat = newChatOf(key);
    const chatEdited = next.local !== "" && localChat !== undefined && chatEdits.has(key);
    const remoteChat = next.local === "" ? undefined : remote?.newChat;
    const newChat = remoteChat && chatEdited ? localChat : remoteChat;
    // Only the project follows other devices. Each client fills in the other settings its own way,
    // so following those too could have two devices correcting each other forever.
    const moved =
      next.base !== base &&
      localChat !== undefined &&
      newChat !== undefined &&
      newChat.projectId !== localChat.projectId;
    if (next.local !== local || moved) {
      if (input.busy?.(ref)) return syncSoon(key);
      applying = true;
      try {
        input.apply(ref, next.local, newChat);
      } finally {
        applying = false;
      }
      if (read(key) !== next.local) return;
    }
    setBase(key, next.base);
    if (next.local !== local) {
      // Another device's text stored without its base would read as typed here after a crash.
      clearTimeout(saveTimer);
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
      saveTimer = setTimeout(save, 0);
    }
    if (next.local !== next.base.text || chatEdited) {
      void write(key, ref, next.local, next.base.revision);
    }
  };

  const write = async (key: string, ref: ScopedThreadRef, text: string, baseRevision: number) => {
    const attempt = Symbol(key);
    const newChat = newChatOf(key);
    const writeId = newWriteId();
    const earlier = unanswered.get(key) ?? new Map<string, string>();
    writing.set(key, attempt);
    unanswered.set(key, new Map(earlier).set(writeId, text));
    // Before it is sent: after a crash, a save nobody remembers reads as text typed since.
    await saveTogether();
    if (writing.get(key) !== attempt) return;
    const result = await runAtomCommand(
      registry,
      input.atoms.write,
      {
        environmentId: ref.environmentId,
        input: {
          threadId: ref.threadId,
          text,
          baseRevision,
          ...(newChat ? { newChat } : {}),
          writeId,
          ...(earlier.size > 0 ? { unanswered: [...earlier.keys()] } : {}),
        },
      },
      { reportFailure: false, reportDefect: false },
    );
    if (disposed || writing.get(key) !== attempt) return;
    writing.delete(key);
    if (result._tag === "Failure") {
      // Only a refusal proves the write was not saved.
      const refused =
        result.cause.reasons.some((reason) => reason._tag === "Fail") &&
        !isLostTransportCause(result.cause);
      if (refused) {
        if (earlier.size > 0) unanswered.set(key, earlier);
        else unanswered.delete(key);
        saveSoon();
      }
      // The next edit or reconnect tries the same text again; one made meanwhile goes out now,
      // unless it is still being typed.
      if (read(key) !== text && !timers.has(key)) sync(key);
      return;
    }
    const { applied, draft, landed } = result.value;
    // The server refuses a late write based on an older revision, so none of them can land now.
    unanswered.delete(key);
    saveSoon();
    // Edits made meanwhile are edits of the saved text, not a conflict with it.
    if (applied) {
      setBase(key, draft);
      if (Equal.equals(newChatOf(key), newChat)) chatEdits.delete(key);
    } else if (landed) {
      setBase(key, { text: earlier.get(landed.writeId) ?? "", revision: landed.revision });
    }
    const known = remotes.get(key)?.revision ?? baseRevision;
    if (draft.revision > known || (!applied && known === baseRevision)) remotes.set(key, draft);
    if (!timers.has(key)) sync(key);
  };

  const receive = (environmentId: EnvironmentId, event: ComposerDraftsEvent) => {
    const changed = new Set<string>();
    if (event.snapshot) {
      live.add(environmentId);
      const drafts = registry.get(input.draftsAtom);
      for (const key of [...bases.keys(), ...remotes.keys(), ...Object.keys(drafts)]) {
        if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
        const base = bases.get(key) ?? NO_DRAFT;
        remotes.set(key, base.text === "" ? base : NO_DRAFT);
        changed.add(key);
      }
    }
    for (const draft of event.drafts) {
      const key = scopedThreadKey(scopeThreadRef(environmentId, draft.threadId));
      if (!event.snapshot && draft.revision <= (remotes.get(key)?.revision ?? 0)) continue;
      if (draft.text !== "" && draft.revision < (bases.get(key)?.revision ?? 0)) doubtful.add(key);
      else doubtful.delete(key);
      remotes.set(key, draft);
      changed.add(key);
    }
    // Text typed a moment ago settles once the typing pauses.
    for (const key of changed) if (!timers.has(key)) sync(key);
  };

  const unsubscribe = (environmentId: EnvironmentId) => {
    subscriptions.get(environmentId)?.();
    subscriptions.delete(environmentId);
    live.delete(environmentId);
  };

  const forget = (environmentId: EnvironmentId) => {
    unsubscribe(environmentId);
    for (const key of [...bases.keys(), ...remotes.keys(), ...writing.keys()]) {
      if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
      bases.delete(key);
      remotes.delete(key);
      unanswered.delete(key);
      doubtful.delete(key);
      writing.delete(key);
      chatEdits.delete(key);
    }
    save();
  };

  const followCatalog = (catalog: EnvironmentCatalogState) => {
    if (!catalog.isReady) return;
    const enabled = new Set(enabledEnvironmentIds(catalog));
    for (const environmentId of catalogIds) {
      if (!catalog.entries.has(environmentId)) {
        forget(environmentId);
        released.delete(environmentId);
      } else if (!enabled.has(environmentId)) unsubscribe(environmentId);
    }
    catalogIds = new Set(catalog.entries.keys());
    for (const environmentId of enabled) {
      if (subscriptions.has(environmentId) || released.has(environmentId)) continue;
      let last: ComposerDraftsEvent | undefined;
      subscriptions.set(
        environmentId,
        registry.subscribe(
          input.atoms.changes({ environmentId, input: {} }),
          (result) => {
            const event = Option.getOrUndefined(AsyncResult.value(result));
            if (event === undefined || event === last) return;
            last = event;
            receive(environmentId, event);
          },
          { immediate: true },
        ),
      );
    }
  };

  void input.load().then((saved) => {
    if (disposed) return;
    for (const [key, { unanswered: texts, ...base }] of Object.entries(
      Option.getOrElse(decodeSyncedDrafts(saved), () => ({})),
    )) {
      bases.set(key, base);
      if (texts !== undefined) unanswered.set(key, new Map(Object.entries(texts)));
    }
    const syncEdits = <A>(
      atom: Atom.Atom<Readonly<Record<string, A>>>,
      onEdit?: (key: string) => void,
    ) => {
      let previous = registry.get(atom);
      return registry.subscribe(atom, (current) => {
        const before = previous;
        previous = current;
        for (const key of new Set([...Object.keys(before), ...Object.keys(current)])) {
          if (Equal.equals(before[key], current[key])) continue;
          if (!applying) onEdit?.(key);
          // A cleared draft was probably just sent, and this device may go to sleep next.
          syncSoon(key, (current[key] ?? "") === "" ? 0 : SYNC_DELAY_MS);
        }
      });
    };
    stops.push(
      syncEdits(input.draftsAtom),
      syncEdits(input.newChatsAtom, (key) => chatEdits.add(key)),
      registry.subscribe(input.catalogValueAtom, followCatalog, { immediate: true }),
    );
  });

  return {
    flush: () => {
      // A busy draft sets its timer again, so walk a copy.
      const pending = Array.from(timers.keys());
      for (const key of pending) sync(key);
      if (saveTimer !== undefined) save();
    },
    release: (environmentIds) => {
      for (const environmentId of environmentIds) {
        released.add(environmentId);
        forget(environmentId);
      }
      return () => {
        for (const environmentId of environmentIds) released.delete(environmentId);
        if (!disposed) followCatalog(registry.get(input.catalogValueAtom));
      };
    },
    dispose: () => {
      disposed = true;
      for (const stop of stops) stop();
      for (const stop of subscriptions.values()) stop();
      for (const timer of timers.values()) clearTimeout(timer);
      if (saveTimer !== undefined) save();
    },
  };
}
