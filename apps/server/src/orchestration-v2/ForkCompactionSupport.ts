import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProviderSessionManagerV2Shape } from "./ProviderSessionManager.ts";

// Adapters whose sessions always offer `compactThread`. ACP agents (Antigravity, Kiro, registry
// agents) compact through their flavor; fx has no compaction. A failed `/compact` still falls
// back to rotation, so this only has to be right in the common case.
const NATIVE_COMPACTION_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "cursor",
  "githubCopilot",
  "muse",
  "opencode",
  "pi",
  "antigravity",
  "kiro",
  "acpRegistry",
]);

export const driverCompactsNatively = (driver: ProviderDriverKind | string): boolean =>
  NATIVE_COMPACTION_DRIVERS.has(driver);

/** A live session answers for itself; without one the driver decides. */
export const providerThreadCompacts = Effect.fn("ForkCompactionSupport.providerThreadCompacts")(
  function* (
    sessions: Pick<ProviderSessionManagerV2Shape, "get">,
    providerThread: Pick<OrchestrationV2ProviderThread, "driver" | "providerSessionId">,
  ) {
    if (providerThread.providerSessionId !== null) {
      const live = yield* sessions
        .get(providerThread.providerSessionId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(live)) return live.value.compactThread !== undefined;
    }
    return driverCompactsNatively(providerThread.driver);
  },
);
