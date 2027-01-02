import {
  ClientPreferences,
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  type ClientSettings,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { BROWSER_STORAGE, browserLocalStorage, type BrowserStorageKey } from "./browserStorage";
import { clearLegacyVoiceChoices, readLegacyVoiceChoices } from "./speech/legacyVoiceChoices";

const WORKTREE_CHOICES_KEY = "t3code:worktree-repository-choices:v1";
const SEARCH_HISTORY_KEY = "t3code:thread-search-history:v1";
const REPLACED_KEY = "iglo-code:replaced-preferences:v1";

// The voice keys need a decision per value, so legacyVoiceChoices.ts reads them.
const entriesOf = <T extends object>(value: T) =>
  Object.entries(value) as Array<[Extract<keyof T, string>, T[keyof T]]>;

const moved = entriesOf(BROWSER_STORAGE).flatMap(([key, use]) =>
  !("as" in use) &&
  "movedTo" in use &&
  typeof use.movedTo === "string" &&
  !use.movedTo.startsWith("voice")
    ? [[key, use.movedTo] as const]
    : [],
);

function read(key: BrowserStorageKey): unknown {
  let raw: string | null = null;
  try {
    raw = browserLocalStorage().getItem(key);
    return raw === null ? undefined : JSON.parse(raw);
  } catch {
    // One of these keys held its text without quotes.
    return raw ?? undefined;
  }
}

function remove(key: BrowserStorageKey) {
  try {
    browserLocalStorage().removeItem(key);
  } catch {}
}

const decoders = Object.fromEntries(
  entriesOf(ClientSettingsSchema.fields).map(([setting, field]) => [
    setting,
    Schema.decodeUnknownOption(field as Schema.Decoder<unknown>),
  ]),
);
const decode = (setting: keyof ClientSettings, value: unknown) =>
  decoders[setting]?.(value) ?? Option.none();
const storable = Object.fromEntries(
  entriesOf(ClientPreferences.fields).map(([setting, field]) => [
    setting,
    Schema.is(field as Schema.Schema<unknown>),
  ]),
);

const WorktreeChoices = Schema.Struct({
  state: Schema.Struct({
    chosenByProject: ClientSettingsSchema.fields.worktreeRepositoriesByProject,
    baseBranchByProject: ClientSettingsSchema.fields.worktreeBaseBranchByProject,
  }),
});

const SearchHistory = Schema.Struct({
  state: Schema.Struct({ queries: ClientSettingsSchema.fields.threadSearchHistory }),
});
const decodeSearchHistory = Schema.decodeUnknownOption(SearchHistory);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface SharedRecords {
  readonly expandedSections: Record<string, boolean>;
  readonly dismissedNotices: Record<string, boolean | number | string>;
}

function addEntries(records: SharedRecords, use: { movedTo: string; as: string }, stored: unknown) {
  const sections = use.movedTo === "expandedSections";
  const record: Record<string, boolean | number | string> =
    records[sections ? "expandedSections" : "dismissedNotices"];
  // One key kept its list under `keys`.
  const value = isRecord(stored) && "keys" in stored ? stored.keys : stored;
  // A list or record of sections named the folded ones.
  if (Array.isArray(value)) {
    for (const id of value) if (typeof id === "string") record[`${use.as}:${id}`] = !sections;
  } else if (isRecord(value)) {
    for (const [id, entry] of Object.entries(value)) {
      if (sections) record[`${use.as}:${id}`] = !entry;
      else if (typeof entry === "number") record[`${use.as}:${id}`] = entry;
    }
  } else if (sections) {
    if (typeof value === "boolean" || value === 1) record[use.as] = Boolean(value);
  } else if (typeof value === "boolean" || typeof value === "string") {
    record[use.as] = value;
  }
}

const movedEntries = entriesOf(BROWSER_STORAGE).flatMap(([key, use]) =>
  "as" in use ? [[key, use] as const] : [],
);

function storedKeys(): ReadonlyArray<BrowserStorageKey> {
  try {
    const storage = browserLocalStorage();
    return Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
      (key): key is BrowserStorageKey => key !== null,
    );
  } catch {
    return [];
  }
}

/** Sections and notices that had a key each, and those keys. */
function readLegacyEntries() {
  const records: SharedRecords = { expandedSections: {}, dismissedNotices: {} };
  const keys = storedKeys().filter((stored) =>
    movedEntries.some(([key, use]) => {
      const prefix = key.endsWith("*") ? key.slice(0, -1) : null;
      if (prefix === null ? stored !== key : !stored.startsWith(prefix)) return false;
      const as = prefix === null ? use.as : use.as.replace("*", stored.slice(prefix.length));
      addEntries(records, { ...use, as }, read(stored));
      return true;
    }),
  );
  return { records, keys };
}

const decodeWorktreeChoices = Schema.decodeUnknownOption(WorktreeChoices);

/** Choices older versions kept under keys of their own. A value that cannot be read stays there. */
export function readLegacyBrowserPreferences(): ClientSettingsPatch {
  const found: Partial<Record<keyof ClientSettings, unknown>> = {};
  for (const [key, setting] of moved) {
    const stored = read(key);
    if (stored === undefined) continue;
    const value = decode(setting, stored);
    // This key could only turn resizing off; its other value never had an effect.
    if (setting === "resizeImageAttachments" && stored === true) continue;
    if (Option.isSome(value)) found[setting] = value.value;
  }
  const choices = decodeWorktreeChoices(read(WORKTREE_CHOICES_KEY));
  if (Option.isSome(choices)) {
    found.worktreeRepositoriesByProject = choices.value.state.chosenByProject;
    found.worktreeBaseBranchByProject = choices.value.state.baseBranchByProject;
  }
  const searches = decodeSearchHistory(read(SEARCH_HISTORY_KEY));
  if (Option.isSome(searches)) found.threadSearchHistory = searches.value.state.queries;
  Object.assign(found, readLegacyEntries().records);
  return { ...nonDefaultPreferences(found as ClientSettingsPatch), ...readLegacyVoiceChoices() };
}

export function clearLegacyBrowserPreferences(): void {
  for (const [key, setting] of moved) {
    const stored = read(key);
    if (stored !== undefined && Option.isSome(decode(setting, stored))) remove(key);
  }
  if (Option.isSome(decodeWorktreeChoices(read(WORKTREE_CHOICES_KEY))))
    remove(WORKTREE_CHOICES_KEY);
  if (Option.isSome(decodeSearchHistory(read(SEARCH_HISTORY_KEY)))) remove(SEARCH_HISTORY_KEY);
  for (const key of readLegacyEntries().keys) remove(key);
  clearLegacyVoiceChoices();
}

export const nonDefaultPreferences = (preferences: ClientSettingsPatch): ClientSettingsPatch =>
  Object.fromEntries(
    entriesOf(preferences).filter(
      ([key, value]) => !Equal.equals(value, DEFAULT_CLIENT_SETTINGS[key]),
    ),
  );

/** A server refuses the whole patch over one value it cannot store. */
export const storablePreferences = (preferences: ClientSettingsPatch): ClientSettingsPatch =>
  Object.fromEntries(entriesOf(preferences).filter(([key, value]) => storable[key]?.(value)));

const idOf = (entry: unknown) =>
  typeof entry === "object" && entry !== null && "id" in entry ? entry.id : entry;

/** Lists and records of things the user made, which add up instead of one replacing the other. */
const COLLECTIONS = [
  "customThemes",
  "pullRequestSavedViews",
  "issueSavedViews",
  "worktreeRepositoriesByProject",
  "worktreeBaseBranchByProject",
  "lastInvokedScriptByProject",
  "threadSearchHistory",
  "expandedSections",
  "dismissedNotices",
] as const satisfies ReadonlyArray<keyof ClientSettings>;

/** The shared collections with what only this browser has; empty when they hold everything. */
export function missingFromShared(
  own: ClientSettingsPatch,
  shared: ClientSettingsPatch,
): ClientSettingsPatch {
  const merged: Partial<Record<keyof ClientSettings, unknown>> = {};
  for (const key of COLLECTIONS) {
    const mine = own[key];
    const theirs = shared[key];
    // An empty shared one was emptied on purpose, so older entries do not come back.
    if (!mine || !theirs || Object.keys(theirs).length === 0) continue;
    if (Array.isArray(mine) && Array.isArray(theirs)) {
      const ids = new Set(theirs.map(idOf));
      const added = mine.filter((entry) => !ids.has(idOf(entry)));
      if (added.length) merged[key] = [...theirs, ...added];
    } else if (Object.keys(mine).some((id) => !Object.hasOwn(theirs, id))) {
      merged[key] = { ...mine, ...theirs };
    }
  }
  return storablePreferences(merged as ClientSettingsPatch);
}

const holds = (shared: unknown, own: unknown): boolean => {
  if (Array.isArray(shared) && Array.isArray(own))
    return own.every((entry) => shared.some((other) => Equal.equals(other, entry)));
  if (isRecord(shared) && isRecord(own))
    return Object.keys(own).every((key) => Equal.equals(shared[key], own[key]));
  return Equal.equals(shared, own);
};

const SHARED_COPY_KEY = "iglo-code:shared-preferences:v1";
const SharedCopy = Schema.fromJsonString(ClientPreferences);
const decodeSharedCopy = Schema.decodeUnknownOption(SharedCopy);
const encodeSharedCopy = Schema.encodeOption(SharedCopy);

/** What the server last shared, for the time before it answers. It is never imported. */
export function readSharedPreferencesCopy(): ClientSettingsPatch | null {
  try {
    return Option.getOrNull(decodeSharedCopy(browserLocalStorage().getItem(SHARED_COPY_KEY)));
  } catch {
    return null;
  }
}

export function writeSharedPreferencesCopy({
  // Kept in the browser already, and large.
  customThemes: _,
  ...preferences
}: ClientSettingsPatch): void {
  const copy = Option.getOrNull(encodeSharedCopy(preferences));
  try {
    if (copy !== null && copy !== browserLocalStorage().getItem(SHARED_COPY_KEY))
      browserLocalStorage().setItem(SHARED_COPY_KEY, copy);
  } catch {}
}

const ImportRecord = Schema.Struct({
  imported: Schema.Boolean,
  replaced: Schema.Record(Schema.String, Schema.Unknown),
});
const decodeImportRecord = Schema.decodeUnknownOption(ImportRecord);
const readRecord = () =>
  Option.getOrElse(decodeImportRecord(read(REPLACED_KEY)), () => ({
    imported: false,
    replaced: {},
  }));

/** False until this browser's older choices were offered to a server once. */
export const browserPreferencesImported = () => readRecord().imported;

/** Keeps the choices of this browser that a shared one is about to replace. */
export function keepReplacedPreferences(
  own: ClientSettingsPatch,
  shared: ClientSettingsPatch,
  imported: boolean,
): void {
  const record = readRecord();
  const replaced = Object.fromEntries(
    entriesOf(own).filter(
      ([key, value]) => key in shared && !(key in record.replaced) && !holds(shared[key], value),
    ),
  );
  if (Object.keys(replaced).length === 0 && (record.imported || !imported)) return;
  try {
    browserLocalStorage().setItem(
      REPLACED_KEY,
      JSON.stringify({
        imported: record.imported || imported,
        replaced: { ...record.replaced, ...replaced },
      }),
    );
  } catch (error) {
    console.error("Could not keep replaced preferences", safeErrorLogAttributes(error));
  }
}
