import { MemoryBinaryNotFound } from "@t3tools/contracts/memory";
import type { MemorySettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import { MemoryInstallation } from "./MemoryInstallation.ts";

const MEMORY_COMMAND = "iglo.memory";

export interface ResolvedMemoryBinary {
  readonly source: "settings" | "managed" | "path";
  readonly path: string;
}

/** Picks the `iglo.memory` binary to run: `memory.binaryPath`, then the managed copy, then `PATH`. */
export class MemoryBinaryResolver extends Context.Service<
  MemoryBinaryResolver,
  {
    /** A managed copy stays on disk until the scope closes, so an update cannot prune it mid-run. */
    readonly resolve: (
      settings: Pick<MemorySettings, "binaryPath">,
    ) => Effect.Effect<ResolvedMemoryBinary, MemoryBinaryNotFound, Scope.Scope>;
  }
>()("t3/memory/MemoryBinaryResolver") {}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const installation = yield* MemoryInstallation;
  const lookup = (command: string) =>
    resolveCommandPath(command, { env: environment }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => null),
    );

  return MemoryBinaryResolver.of({
    resolve: Effect.fn("MemoryBinaryResolver.resolve")(function* (settings) {
      // An explicit path never falls back: running a different binary than the one named would surprise.
      if (settings.binaryPath !== "") {
        const configured = expandHomePath(settings.binaryPath, home);
        const resolved = yield* lookup(configured);
        if (resolved === null) {
          return yield* new MemoryBinaryNotFound({ source: "settings", path: configured });
        }
        return { source: "settings", path: resolved };
      }
      const managed = yield* installation.acquire;
      if (managed !== null) return { source: "managed", path: managed };
      const resolved = yield* lookup(MEMORY_COMMAND);
      if (resolved === null) return yield* new MemoryBinaryNotFound({ source: "path" });
      return { source: "path", path: resolved };
    }),
  });
});

export const layer = Layer.effect(MemoryBinaryResolver, make);
