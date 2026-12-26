import * as NodeNet from "node:net";
import * as FileSystem from "effect/FileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as DesktopHomes from "../DesktopHomes.ts";

await Effect.runPromise(
  Effect.gen(function* () {
    const [root, stateDir] = process.argv.slice(2);
    if (!root || !stateDir) return yield* Effect.die("Missing test directories");
    const fs = yield* FileSystem.FileSystem;
    const allocate = yield* DesktopHomes.make(root, stateDir);
    const other = yield* DesktopHomes.make(root, stateDir + "-foreign");
    if (!other) return yield* Effect.die("Missing other allocator");
    if (!allocate) return yield* Effect.die("Cannot create desktop homes");
    for (const name of ["stale", "replaced", "linked", "forged", "foreign"]) {
      const home = yield* name === "foreign" ? other : allocate;
      if (!home) return yield* Effect.die("Missing desktop home");
      yield* fs.writeFileString(home + "/" + name, "synthetic");
      if (name === "stale")
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              NodeNet.createServer()
                .once("error", reject)
                .listen(home + "/wayland-0", resolve);
            }),
        );
    }
    process.stdout.write("ready");
    return yield* Effect.never;
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
