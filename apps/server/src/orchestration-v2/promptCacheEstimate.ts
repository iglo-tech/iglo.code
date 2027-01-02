import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const MINUTE_MS = 60_000;

/** Compacting ahead of an estimated expiry costs a request, so a short guess never schedules one. */
const MIN_IDLE_LIFETIME_MS = 30 * MINUTE_MS;

interface CacheOwner {
  readonly driver: string;
  readonly model: string;
  readonly authType: string | undefined;
}

/**
 * How long a prompt cache lasts after its last request, for providers that do not report it. A
 * wrong guess only costs one uncached compaction. Known to run long: OpenCode 1 and Cursor stamp a
 * turn's end rather than its last request.
 */
export function estimatedPromptCacheLifetimeMs({
  driver,
  model,
  authType,
}: CacheOwner): number | undefined {
  // Claude reports its own expiry; a sample without one is unknown on purpose.
  if (driver === "claudeAgent") return undefined;
  // Measured December 2026 on gpt-6.3-astra: 93% of requests still hit after 45-60 idle minutes,
  // 83% after 1-2 hours. OpenAI documents no lifetime for ChatGPT logins.
  if (driver === "codex" && authType === "chatgpt") return 60 * MINUTE_MS;
  // 30-minute minimum from GPT-5.6, refreshed by reads; typically about 30 minutes before that:
  // https://developers.openai.com/api/docs/guides/prompt-caching
  if (driver === "codex" && authType === "apiKey") return 30 * MINUTE_MS;
  // Measured: 7 of 7 requests hit after 15-60 idle minutes, 0 of 6 after 2 hours. DeepSeek says
  // "a few hours to a few days", but OpenCode Go may use another host:
  // https://api-docs.deepseek.com/guides/kv_cache
  if (driver === "opencode" && model.startsWith("opencode-go/deepseek")) return 60 * MINUTE_MS;
  // Gemini 4's default minimum from 2027-01-12 (https://ai.google.dev/gemini-api/docs/caching),
  // and a safe floor elsewhere: Claude through Pi measured 100% at 1-5 minutes, 81% at 5-10.
  return 5 * MINUTE_MS;
}

interface Source {
  readonly projections: Pick<ProjectionStoreV2Shape, "getPromptCacheSample">;
  readonly providers: Option.Option<Pick<ProviderRegistry["Service"], "getProviders">>;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}

const authTypeOf = (providers: Source["providers"], instanceId: ProviderInstanceId) =>
  Option.isNone(providers)
    ? Effect.undefined
    : Effect.map(providers.value.getProviders, (list) => {
        const auth = list.find((provider) => provider.instanceId === instanceId)?.auth;
        // A custom endpoint has its own cache, whichever account is signed in.
        return auth?.endpoint || auth?.endpointUnknown ? undefined : auth?.type;
      });

/** Whether the run's session still has a warm prompt cache, by its reported or estimated expiry. */
export const isPromptCacheLikelyWarm = Effect.fn("promptCacheEstimate.isPromptCacheLikelyWarm")(
  function* ({ projections, providers, threadId, runId }: Source) {
    const sample = yield* projections.getPromptCacheSample(threadId, runId);
    if (!sample) return false;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (sample.reportedExpiryMs !== undefined) return nowMs < sample.reportedExpiryMs;
    if (sample.lastRequestMs === undefined) return false;
    const authType = yield* authTypeOf(providers, sample.providerInstanceId);
    const lifetimeMs = estimatedPromptCacheLifetimeMs({ ...sample, authType });
    return lifetimeMs !== undefined && nowMs < sample.lastRequestMs + lifetimeMs;
  },
);

/** The estimated expiry an idle compaction may aim for, or undefined when there is none. */
export const estimatedIdleCacheEndMs = Effect.fn("promptCacheEstimate.estimatedIdleCacheEndMs")(
  function* ({
    projections,
    providers,
    threadId,
    runId,
    driver,
    modelSelection,
  }: Source & {
    readonly driver: string;
    readonly modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string };
  }) {
    const authType = yield* authTypeOf(providers, modelSelection.instanceId);
    const lifetimeMs = estimatedPromptCacheLifetimeMs({
      driver,
      model: modelSelection.model,
      authType,
    });
    if (lifetimeMs === undefined || lifetimeMs < MIN_IDLE_LIFETIME_MS) return;
    const sample = yield* projections.getPromptCacheSample(threadId, runId);
    return sample?.lastRequestMs === undefined ? undefined : sample.lastRequestMs + lifetimeMs;
  },
);
