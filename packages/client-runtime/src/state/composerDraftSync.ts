import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_DRAFT_MAX_LENGTH,
  COMPOSER_DRAFT_MAX_ITEMS_LENGTH,
  type ComposerDraft,
  type ComposerDraftItem,
  type ComposerDraftsEvent,
  type ComposerNewChat,
} from "@t3tools/contracts/composerDraft";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  ensureInlineContextReferences,
  removeInlineContextReference,
} from "../composerEditor/inlineContextReferences.ts";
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

/** An unsent message as one device holds it. */
export interface ComposerDraftContent {
  readonly text: string;
  readonly items: ReadonlyArray<ComposerDraftItem>;
}
const NO_CONTENT: ComposerDraftContent = { text: "", items: [] };

/** Versions by context id: enough to tell what changed, without a second copy of the content. */
const ItemVersions = Schema.Record(Schema.String, Schema.String);
type ItemVersions = typeof ItemVersions.Type;

const SyncedDraft = Schema.Struct({
  text: Schema.String,
  revision: Schema.Int,
  items: ItemVersions.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
});
type SyncedDraft = typeof SyncedDraft.Type;
const NO_DRAFT: SyncedDraft = { text: "", revision: 0, items: {} };

type RemoteDraft = ComposerDraftContent & Pick<ComposerDraft, "revision" | "newChat">;
const NO_REMOTE: RemoteDraft = { ...NO_CONTENT, revision: 0 };

const versionsOf = (items: ReadonlyArray<ComposerDraftItem>): ItemVersions =>
  Object.fromEntries(items.map(({ contextId, version }) => [contextId, version]));
const sameItems = (items: ReadonlyArray<ComposerDraftItem>, versions: ItemVersions) =>
  items.length === Object.keys(versions).length &&
  items.every(({ contextId, version }) => versions[contextId] === version);
const isEmpty = ({ text, items }: ComposerDraftContent) => text === "" && items.length === 0;
const isNothing = ({ text, items }: Omit<SyncedDraft, "revision">) =>
  text === "" && Object.keys(items).length === 0;

const UnansweredWrite = Schema.Struct({ text: Schema.String, items: ItemVersions });
type UnansweredWrite = typeof UnansweredWrite.Type;

const SavedDraft = Schema.Struct({
  ...SyncedDraft.fields,
  /** By write id. Before drafts held items, only the text was saved. */
  unanswered: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Union([Schema.String, UnansweredWrite])),
  ),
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

/** Additions from both sides stay, and what either side removed stays removed. */
function mergeItems(
  local: ReadonlyArray<ComposerDraftItem>,
  base: ItemVersions,
  remote: ReadonlyArray<ComposerDraftItem>,
): ReadonlyArray<ComposerDraftItem> {
  const localById = new Map(local.map((item) => [item.contextId, item]));
  const remoteIds = new Set(remote.map(({ contextId }) => contextId));
  return [
    ...remote.flatMap((item) => {
      const own = localById.get(item.contextId);
      if (own === undefined) return item.contextId in base ? [] : [item];
      const takeRemote =
        item.contextId in base
          ? item.version !== base[item.contextId]
          : own.attachmentId === undefined && item.attachmentId !== undefined;
      return [takeRemote ? item : own];
    }),
    ...local.filter(({ contextId }) => !remoteIds.has(contextId) && !(contextId in base)),
  ];
}

function mergeTexts(local: string, base: string, remote: string, restored: boolean): string {
  if (remote === base) return local;
  if (local === base && !restored) return remote;
  if (local.includes(remote)) return local;
  if (remote.includes(local)) return remote;
  return (restored ? null : mergeEdits(base, remote, local)) ?? `${remote}\n\n${local}`;
}

/** Settles this device's draft with the server's. `base` is what the two last agreed on. */
export function reconcileComposerDraft(input: {
  readonly local: ComposerDraftContent;
  readonly base: SyncedDraft;
  readonly remote: RemoteDraft;
}): { readonly local: ComposerDraftContent; readonly base: SyncedDraft } {
  const { local, base, remote } = input;
  // The same draft under a new revision: another device changed only what the new chat starts with.
  // Another draft under the same revision: the server was restored from a backup and counts again.
  if (remote.text === base.text && sameItems(remote.items, base.items)) {
    return {
      local,
      base: remote.revision === base.revision ? base : { ...base, revision: remote.revision },
    };
  }
  const agreed = {
    text: remote.text,
    revision: remote.revision,
    items: versionsOf(remote.items),
  };
  // After a restore the server's draft can be older than this device's or made since, so keep
  // both. A missing draft is a clear.
  const restored = remote.revision < base.revision && !isEmpty(remote);
  if (local.text === base.text && sameItems(local.items, base.items) && !restored) {
    return { local: { text: remote.text, items: remote.items }, base: agreed };
  }
  const items = mergeItems(local.items, restored ? {} : base.items, remote.items);
  const kept = new Set<string>(items.map(({ contextId }) => contextId));
  const sides = [versionsOf(local.items), base.items, agreed.items];
  const known = new Set(sides.flatMap(Object.keys));
  // Chips only some sides have would make the same words look edited, so they go in afterwards.
  const moving = new Set([...known].filter((id) => !sides.every((side) => id in side)));
  const words = (text: string) => removeInlineContextReference(text, moving).prompt;
  const text =
    remote.text === base.text
      ? local.text
      : local.text === base.text && !restored
        ? remote.text
        : mergeTexts(words(local.text), words(base.text), words(remote.text), restored);
  const gone = new Set([...known].filter((id) => !kept.has(id)));
  return {
    local: {
      text: ensureInlineContextReferences(
        removeInlineContextReference(text, gone).prompt,
        [remote.text, local.text]
          .flatMap(collectComposerContextReferences)
          .filter(({ contextId }) => kept.has(contextId)),
      ),
      items,
    },
    base: agreed,
  };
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

/** Keeps each thread's unsent message the same on every client connected to the thread's server. */
export function startComposerDraftSync(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly atoms: Pick<ComposerDraftAtoms, "changes"> & {
    readonly write: Pick<ComposerDraftAtoms["write"], "label" | "run">;
  };
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  /** Unsent messages by scoped thread key; null for one that stays on this device. */
  readonly draftsAtom: Atom.Atom<Readonly<Record<string, ComposerDraftContent | null>>>;
  /**
   * What each unsent new chat starts with, by scoped key of the thread it will create. Its message is
   * in `draftsAtom` under the same key.
   */
  readonly newChatsAtom: Atom.Atom<Readonly<Record<string, ComposerNewChat>>>;
  /**
   * Shows the message as the thread's draft, including items this device cannot open. With `newChat` the thread does not exist yet: open an
   * unsent new chat for it, or if this device has one, move it to that project and leave the
   * other settings as they are here. Without it, no unsent new chat is left for the thread.
   */
  readonly apply: (
    thread: ScopedThreadRef,
    draft: ComposerDraftContent,
    newChat?: ComposerNewChat,
  ) => void;
  /** Whether changing the thread's draft now would interrupt the user; asked again until it is not. */
  readonly busy?: (thread: ScopedThreadRef) => boolean;
  /** Resolves with the last `save` once this device's drafts are in `draftsAtom`. */
  readonly load: () => Promise<string | null | undefined>;
  /** Must wait for `draftsAtom` to be saved: a base newer than its draft reads as an edit. */
  readonly save: (saved: string) => unknown;
}): ComposerDraftSync {
  const { registry } = input;
  const bases = new Map<string, SyncedDraft>();
  const remotes = new Map<string, RemoteDraft>();
  /** What each subscription last sent, which a later event leaves out if it is the same. */
  const streamedItems = new Map<string, ReadonlyArray<ComposerDraftItem>>();
  /** New chats whose settings were changed on this device since the server last took them. */
  const chatEdits = new Set<string>();
  let applying = false;
  /** Writes the server may have saved without this device hearing of it, by write id. */
  const unanswered = new Map<string, Map<string, UnansweredWrite>>();
  /** Drafts a snapshot showed older than agreed: read before this device's last save, or restored. */
  const doubtful = new Set<string>();
  const writing = new Map<string, symbol>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const subscriptions = new Map<EnvironmentId, () => void>();
  /** Environments whose snapshot arrived. An older server never sends one. */
  const live = new Set<EnvironmentId>();
  const keepsItems = new Set<EnvironmentId>();
  const released = new Set<EnvironmentId>();
  let catalogIds: ReadonlySet<EnvironmentId> = new Set();
  const stops: Array<() => void> = [];
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const read = (key: string) => {
    const { [key]: draft = NO_CONTENT } = registry.get(input.draftsAtom);
    if (draft === null || draft.text.length > COMPOSER_DRAFT_MAX_LENGTH) return null;
    const environmentId = parseScopedThreadKey(key)?.environmentId;
    if (environmentId !== undefined && !keepsItems.has(environmentId)) {
      return draft.items.length > 0 || collectComposerContextReferences(draft.text).length > 0
        ? null
        : draft;
    }
    return draft.items.length > 0 &&
      JSON.stringify(draft.items).length > COMPOSER_DRAFT_MAX_ITEMS_LENGTH
      ? null
      : draft;
  };

  const newChatOf = (key: string) => registry.get(input.newChatsAtom)[key];

  const save = () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const saved: Record<string, typeof SavedDraft.Type> = {};
    for (const [key, base] of bases) if (!isNothing(base)) saved[key] = base;
    for (const [key, writes] of unanswered) {
      saved[key] = { ...(bases.get(key) ?? NO_DRAFT), unanswered: Object.fromEntries(writes) };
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
    let local = read(key);
    if (local === null) return;
    const base = bases.get(key) ?? NO_DRAFT;
    // Until the server says whether it saved a write whose reply was lost, its draft can look
    // like another device's, and one sent since would come back from here.
    // It also knows whether a doubtful draft is real: it refuses this write if so.
    if (doubtful.delete(key) || unanswered.has(key)) {
      return void write(key, ref, local, base.revision);
    }
    const remote = remotes.get(key);
    const next = remote ? reconcileComposerDraft({ local, base, remote }) : { local, base };
    const localChat = newChatOf(key);
    const chatEdited = !isEmpty(next.local) && localChat !== undefined && chatEdits.has(key);
    const remoteChat = isEmpty(next.local) ? undefined : remote?.newChat;
    const newChat = remoteChat && chatEdited ? localChat : remoteChat;
    // Only the project follows other devices. Each client fills in the other settings its own way,
    // so following those too could have two devices correcting each other forever.
    const moved =
      next.base !== base &&
      localChat !== undefined &&
      newChat !== undefined &&
      newChat.projectId !== localChat.projectId;
    const received =
      next.local.text !== local.text || !sameItems(next.local.items, versionsOf(local.items));
    if (received || moved) {
      if (input.busy?.(ref)) return syncSoon(key);
      applying = true;
      try {
        input.apply(ref, next.local, newChat);
      } finally {
        applying = false;
      }
      // A draft has room for one reply, so what it holds now can be less than it was given.
      local = read(key);
      if (local === null || local.text !== next.local.text) return;
    }
    setBase(key, next.base);
    if (received) {
      // Another device's text stored without its base would read as typed here after a crash.
      clearTimeout(saveTimer);
      // oxlint-disable-next-line effecttsgo/global-timers -- a plain store callback, outside Effect.
      saveTimer = setTimeout(save, 0);
    }
    if (local.text !== next.base.text || !sameItems(local.items, next.base.items) || chatEdited) {
      void write(key, ref, local, next.base.revision);
    }
  };

  const write = async (
    key: string,
    ref: ScopedThreadRef,
    { text, items }: ComposerDraftContent,
    baseRevision: number,
  ) => {
    const attempt = Symbol(key);
    const newChat = newChatOf(key);
    const writeId = newWriteId();
    const earlier = unanswered.get(key) ?? new Map<string, UnansweredWrite>();
    const sent = { text, items: versionsOf(items) };
    // An unanswered write may have changed the items the server has now.
    const itemsChanged =
      keepsItems.has(ref.environmentId) &&
      (earlier.size > 0 || !sameItems(items, (bases.get(key) ?? NO_DRAFT).items));
    writing.set(key, attempt);
    unanswered.set(key, new Map(earlier).set(writeId, sent));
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
          ...(itemsChanged ? { items } : {}),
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
      const held = read(key);
      const same = held?.text === text && sameItems(held.items, sent.items);
      if (!same && !timers.has(key)) sync(key);
      return;
    }
    const { applied, draft, landed } = result.value;
    // The server refuses a late write based on an older revision, so none of them can land now.
    unanswered.delete(key);
    saveSoon();
    // Edits made meanwhile are edits of the saved text, not a conflict with it.
    if (applied) {
      setBase(key, { ...sent, revision: draft.revision });
      if (Equal.equals(newChatOf(key), newChat)) chatEdits.delete(key);
    } else if (landed) {
      const saved = earlier.get(landed.writeId) ?? { text: "", items: {} };
      setBase(key, { ...saved, revision: landed.revision });
    }
    const known = remotes.get(key)?.revision ?? baseRevision;
    if (draft.revision > known || (!applied && known === baseRevision)) {
      remotes.set(key, { ...draft, items: draft.items ?? (applied ? items : []) });
    }
    if (!timers.has(key)) sync(key);
  };

  const receive = (environmentId: EnvironmentId, event: ComposerDraftsEvent) => {
    const changed = new Set<string>();
    if (event.snapshot) {
      live.add(environmentId);
      if (event.keepsItems) keepsItems.add(environmentId);
      else keepsItems.delete(environmentId);
      const drafts = registry.get(input.draftsAtom);
      for (const key of [...bases.keys(), ...remotes.keys(), ...Object.keys(drafts)]) {
        if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
        const base = bases.get(key) ?? NO_DRAFT;
        remotes.set(key, isNothing(base) ? { ...NO_REMOTE, revision: base.revision } : NO_REMOTE);
        streamedItems.delete(key);
        changed.add(key);
      }
    }
    for (const draft of event.drafts) {
      const key = scopedThreadKey(scopeThreadRef(environmentId, draft.threadId));
      const items = draft.items ?? streamedItems.get(key) ?? [];
      streamedItems.set(key, items);
      const remote = { ...draft, items };
      if (!event.snapshot && draft.revision <= (remotes.get(key)?.revision ?? 0)) continue;
      if (!isEmpty(remote) && draft.revision < (bases.get(key)?.revision ?? 0)) doubtful.add(key);
      else doubtful.delete(key);
      remotes.set(key, remote);
      changed.add(key);
    }
    // Text typed a moment ago settles once the typing pauses.
    for (const key of changed) if (!timers.has(key)) sync(key);
  };

  const unsubscribe = (environmentId: EnvironmentId) => {
    subscriptions.get(environmentId)?.();
    subscriptions.delete(environmentId);
    live.delete(environmentId);
    keepsItems.delete(environmentId);
  };

  const forget = (environmentId: EnvironmentId) => {
    unsubscribe(environmentId);
    for (const key of [...bases.keys(), ...remotes.keys(), ...writing.keys()]) {
      if (parseScopedThreadKey(key)?.environmentId !== environmentId) continue;
      bases.delete(key);
      remotes.delete(key);
      streamedItems.delete(key);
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
    for (const [key, { unanswered: writes, ...base }] of Object.entries(
      Option.getOrElse(decodeSyncedDrafts(saved), () => ({})),
    )) {
      bases.set(key, base);
      if (writes === undefined) continue;
      unanswered.set(
        key,
        new Map(
          Object.entries(writes).map(([id, write]) => [
            id,
            typeof write === "string" ? { text: write, items: {} } : write,
          ]),
        ),
      );
    }
    const syncEdits = <A>(
      atom: Atom.Atom<Readonly<Record<string, A>>>,
      isClear: (value: A | undefined) => boolean,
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
          syncSoon(key, isClear(current[key]) ? 0 : SYNC_DELAY_MS);
        }
      });
    };
    stops.push(
      syncEdits(input.draftsAtom, (draft) => !draft || isEmpty(draft)),
      syncEdits(
        input.newChatsAtom,
        (chat) => chat === undefined,
        (key) => chatEdits.add(key),
      ),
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
