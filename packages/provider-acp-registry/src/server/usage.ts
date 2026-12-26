import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { AcpRegistrySettings } from "../settings.ts";

// Vibe writes cumulative per-session token counts under
// `<vibe home>/logs/session/unified/<session id>/` (`CURRENT` generation:
// `projection-state.json` totals, `runtime-state.json` model) and a
// `.session-index.json` catalog that can lag or lead; keep the newer reading.
const MISTRAL_VIBE_AGENT_ID = "mistral-vibe";
const UNKNOWN_MODEL = "unknown";

function isMistralVibeInstance(config: AcpRegistrySettings | undefined): boolean {
  if (config === undefined) return false;
  if (config.source === "registry") return config.agentId === MISTRAL_VIBE_AGENT_ID;
  // Local commands run the vibe ACP binary (`vibe-acp`) or a `mistral-vibe` build.
  return config.commandPath.split(/[\\/]/).at(-1)?.toLowerCase().includes("vibe") ?? false;
}

// Vibe records model IDs with a trailing build number (mistral-large-4-0-3)
// while the shared price table lists the base (mistral-large-4-0).
const mistralVibeRateModel = (model: string): string => {
  const match = /^(mistral-[a-z]+-\d+-\d+)-\d+$/i.exec(model);
  return match === null ? model : match[1]!;
};

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

interface SessionUsageReading {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
  readonly updatedAt: number;
  readonly model: string | null;
}

/**
 * Vibe's `inputTokens` includes the cached portion, so the uncached share is
 * the difference. Tokens without a usable timestamp cannot be bucketed, so
 * they count as unreadable rather than empty.
 */
type TokenUsageReading =
  | { readonly kind: "usage"; readonly reading: SessionUsageReading }
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable" };

function readTokenUsage(
  tokenUsage: unknown,
  updatedAt: unknown,
  model: unknown,
): TokenUsageReading {
  const usage = object(tokenUsage);
  const inputTokens = tokenCount(usage.inputTokens);
  const cachedInputTokens = Math.min(tokenCount(usage.cachedInputTokens), inputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  if (inputTokens + outputTokens === 0) return { kind: "empty" };
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return { kind: "unreadable" };
  return {
    kind: "usage",
    reading: { inputTokens, cachedInputTokens, outputTokens, updatedAt, model: text(model) },
  };
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

// Untraced: a scan reads one small JSON per session, like UsageService's per-file reads.
const readJsonFile = Effect.fnUntraced(function* (
  filePath: string,
): Effect.fn.Return<unknown, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((source) => Option.getOrNull(decodeUnknownJson(source))),
    Effect.orElseSucceed(() => null),
  );
});

// Unlike the per-session reads, a failed catalog read can silently discard
// newer journal-backed totals, so the caller needs to know it failed. A
// missing catalog is not a failure: Vibe only writes it when it lists
// sessions, and the published generations remain the primary source.
const readCatalogJsonFile = Effect.fn("mistralVibeUsage.readCatalogJsonFile")(function* (
  filePath: string,
): Effect.fn.Return<{ value: unknown; failed: boolean }, never, FileSystem.FileSystem> {
  const fileSystem = yield* FileSystem.FileSystem;
  const result = yield* fileSystem.readFileString(filePath).pipe(
    Effect.map((source) => ({ kind: "read" as const, source })),
    Effect.catchTags({
      PlatformError: (error) =>
        Effect.succeed(
          error.reason._tag === "NotFound"
            ? { kind: "missing" as const }
            : { kind: "failed" as const },
        ),
    }),
  );
  if (result.kind === "missing") return { value: null, failed: false };
  if (result.kind === "failed") return { value: null, failed: true };
  return Option.match(decodeUnknownJson(result.source), {
    onNone: () => ({ value: null, failed: true }),
    onSome: (value) => ({ value, failed: false }),
  });
});

function parseSessionCatalog(parsed: unknown): {
  readonly readings: ReadonlyMap<string, SessionUsageReading>;
  readonly unreadable: ReadonlySet<string>;
} {
  const readings = new Map<string, SessionUsageReading>();
  const unreadable = new Set<string>();
  const document = object(parsed);
  const list = Array.isArray(document.entries) ? document.entries : [];
  for (const entry of list) {
    const record = object(entry);
    const sessionId = text(record.session_id) ?? text(object(record.identity).session_id);
    if (sessionId === null) continue;
    const session = object(record.session);
    const result = readTokenUsage(
      session.tokenUsage,
      session.updatedAt,
      object(record.metadata).active_model,
    );
    if (result.kind === "usage") readings.set(sessionId, result.reading);
    else if (result.kind === "unreadable") unreadable.add(sessionId);
  }
  return { readings, unreadable };
}

// Per-session reads run once per session per scan, so like UsageService's
// per-file reads they stay untraced; scanSessionRoot annotates the counts.
const readRuntimeStateModel = Effect.fnUntraced(function* (
  generationDir: string,
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const runtimeState = yield* readJsonFile(path.join(generationDir, "runtime-state.json"));
  return text(object(object(runtimeState).session_metadata).active_model);
});

type SessionReadResult =
  | {
      readonly kind: "usage";
      readonly projectionPath: string;
      readonly reading: SessionUsageReading;
      readonly model: string;
    }
  // A readable session with no usage yet (a fresh session before its first
  // turn completes).
  | { readonly kind: "empty" }
  // Session data exists but could not be read, so its usage is missing.
  | { readonly kind: "unreadable" };

// Untraced for the same per-session reason as readRuntimeStateModel.
const readSessionDirectory = Effect.fnUntraced(function* (
  sessionDir: string,
  catalogEntry: SessionUsageReading | undefined,
  catalogUnreadable: boolean,
): Effect.fn.Return<SessionReadResult | null, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fileSystem.stat(sessionDir).pipe(
    Effect.map((info) => ({ ok: true as const, info })),
    Effect.orElseSucceed(() => ({ ok: false as const })),
  );
  // A discovered session that cannot be stat'ed (permissions, a dangling
  // symlink, a race with deletion) is unreadable, not absent.
  if (!stat.ok) return { kind: "unreadable" };
  // Names that are not directories (stray files) are not sessions.
  if (stat.info.type !== "Directory") return null;
  const generationsDir = path.join(sessionDir, "generations");
  const generationNames = yield* fileSystem.readDirectory(generationsDir).pipe(
    Effect.map((names) => names.filter((name) => /^\d{16}$/.test(name)).sort()),
    Effect.orElseSucceed(() => [] as string[]),
  );
  // `CURRENT` names the published generation; a missing or stale pointer falls
  // back to the last generation on disk.
  const current = yield* readJsonFile(path.join(sessionDir, "CURRENT"));
  const currentGeneration = text(object(current).generation);
  const generation =
    currentGeneration !== null && generationNames.includes(currentGeneration)
      ? currentGeneration
      : (generationNames.at(-1) ?? null);
  // No published generation on disk: the journal-backed catalog reading is
  // the only source for this session, and the session directory is the
  // stable path since no projection file exists.
  if (generation === null) {
    if (catalogEntry === undefined) return { kind: "unreadable" };
    return {
      kind: "usage",
      projectionPath: sessionDir,
      reading: catalogEntry,
      model: catalogEntry.model ?? UNKNOWN_MODEL,
    };
  }
  const generationDir = path.join(generationsDir, generation);
  const projectionPath = path.join(generationDir, "projection-state.json");
  const projection = yield* readJsonFile(projectionPath);
  const session = object(object(object(projection).snapshot).session);
  const published = readTokenUsage(session.tokenUsage, session.updatedAt, null);
  const publishedReading = published.kind === "usage" ? published.reading : undefined;
  // The catalog is journal-backed, so it can carry usable totals even when the
  // published projection is empty or unreadable; skip only when both are gone.
  const reading =
    publishedReading === undefined
      ? catalogEntry
      : catalogEntry !== undefined && catalogEntry.updatedAt > publishedReading.updatedAt
        ? catalogEntry
        : publishedReading;
  if (reading === undefined) {
    return published.kind === "unreadable" || projection === null || catalogUnreadable
      ? { kind: "unreadable" }
      : { kind: "empty" };
  }
  // The active model is fixed for a session's lifetime, so the catalog's copy
  // is authoritative even when its usage reading lost the freshness race.
  const model =
    catalogEntry?.model ?? (yield* readRuntimeStateModel(generationDir)) ?? UNKNOWN_MODEL;
  return { kind: "usage", projectionPath, reading, model };
});

function toUsageRecord(
  sessionId: string,
  root: string,
  reading: SessionUsageReading,
  model: string,
): UsageRecord {
  const totals: UsageTokenTotals = {
    uncachedInputTokens: Math.max(0, reading.inputTokens - reading.cachedInputTokens),
    cachedInputTokens: reading.cachedInputTokens,
    cacheCreationTokens: 0,
    outputTokens: reading.outputTokens,
    // Vibe folds reasoning into outputTokens and does not break it out.
    reasoningTokens: 0,
  };
  const rateModel = mistralVibeRateModel(model);
  return {
    provider: "mistral",
    timestampMs: reading.updatedAt,
    model,
    sessionId,
    totals,
    // Vibe persists token counts but no dollar cost; the shared price table
    // estimates cost for models it knows.
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `mistral:${root}:session:${sessionId}`,
    ...(rateModel === model ? {} : { rateModel }),
  };
}

const resolveVibeSessionRoot = Effect.fn("mistralVibeUsage.resolveVibeSessionRoot")(function* (
  environment: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const configured = environment["VIBE_HOME"]?.trim();
  const vibeHome = configured ? expandHomePath(configured, home) : path.join(home, ".vibe");
  const resolved = path.resolve(vibeHome);
  const canonical = yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  return path.join(canonical, "logs", "session", "unified");
});

/** Session reads are small JSON documents; a few at a time keep a large history off the event loop's critical path. */
const SESSION_READ_CONCURRENCY = 8;

const scanSessionRoot = Effect.fn("mistralVibeUsage.scanSessionRoot")(function* (
  root: string,
  windowStartMs: number,
): Effect.fn.Return<ProviderUsageScan, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const existence = yield* fileSystem.exists(root).pipe(
    Effect.map((exists) => ({ exists, failed: false as const })),
    Effect.catchCause(() => Effect.succeed({ exists: false, failed: true as const })),
  );
  // A root that exists but cannot be checked (permissions, a non-directory
  // path component) must not be reported as missing.
  if (existence.failed) {
    return {
      dir: root,
      files: [],
      status: "partial" as const,
      message: "The Mistral Vibe session root could not be read.",
    };
  }
  if (!existence.exists) return { dir: root, files: null };
  const catalogRead = yield* readCatalogJsonFile(path.join(root, ".session-index.json"));
  const catalog = parseSessionCatalog(catalogRead.value);
  const directory = yield* fileSystem.readDirectory(root).pipe(
    Effect.map((names) => ({ names, failed: false as const })),
    Effect.orElseSucceed(() => ({ names: [] as string[], failed: true as const })),
  );
  const sessionNames = directory.names.filter((name) => !name.startsWith(".")).sort();
  const results = yield* Effect.forEach(
    sessionNames,
    (name) =>
      Effect.map(
        readSessionDirectory(
          path.join(root, name),
          catalog.readings.get(name),
          catalog.unreadable.has(name),
        ),
        (result) => ({ name, result }) as const,
      ),
    { concurrency: SESSION_READ_CONCURRENCY },
  );
  const files: { path: string; records: UsageRecord[] }[] = [];
  let unreadable = 0;
  let skipped = 0;
  for (const { name, result } of results) {
    if (result === null || result.kind === "empty") continue;
    if (result.kind === "unreadable") {
      unreadable += 1;
      continue;
    }
    if (result.reading.updatedAt < windowStartMs) {
      skipped += 1;
      continue;
    }
    files.push({
      path: result.projectionPath,
      records: [toUsageRecord(name, root, result.reading, result.model)],
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  yield* Effect.annotateCurrentSpan({
    "usage.sessions": results.length,
    "usage.sessions_unreadable": unreadable,
    "usage.sessions_outside_window": skipped,
  });
  const incomplete = catalogRead.failed || directory.failed || unreadable > 0;
  return {
    dir: root,
    files,
    status: incomplete ? ("partial" as const) : ("ok" as const),
    ...(incomplete ? { message: "Some Mistral Vibe sessions could not be read." } : {}),
  };
});

export type MistralVibeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

export const mistralVibeUsageReader: ProviderUsageReader<
  AcpRegistrySettings,
  MistralVibeUsageReaderEnv
> = {
  kind: "scan",
  provider: "mistral",
  rateModel: mistralVibeRateModel,
  scan: Effect.fn("mistralVibeUsageReader.scan")(function* ({ instances, windowStartMs }) {
    const roots = new Set<string>();
    for (const instance of instances) {
      if (!isMistralVibeInstance(instance.config)) continue;
      roots.add(yield* resolveVibeSessionRoot(instance.environment));
    }
    return yield* Effect.forEach([...roots], (root) => scanSessionRoot(root, windowStartMs), {
      concurrency: "unbounded",
    });
  }),
};
