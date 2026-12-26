// oxlint-disable effecttsgo/node-builtin-import -- Force-stop only the synthetic owner captured at spawn.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DesktopHomes from "./DesktopHomes.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as LinuxDesktop from "./LinuxDesktop.ts";

it.effect("an unsupported host never uses an inherited display or starts any process", () =>
  Effect.gen(function* () {
    const host = yield* LinuxDesktop.LinuxDesktop;
    expect((yield* host.start.pipe(Effect.flip)).reason).toBe("unsupported");
  }).pipe(
    Effect.provide(
      LinuxDesktop.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "desktop-unsupported-" })),
      ),
    ),
    Effect.provideService(HostProcess.Environment, { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () => Effect.die("unexpected process"),
    }),
    Effect.provide(NodeServices.layer),
  ),
);

describe.runIf(HostProcess.Platform.defaultValue() === "linux")("desktop recovery", () => {
  it.live("a fresh host removes only its dead owner's marked directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "ig-" });
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const { BUN_EXECUTABLE } = yield* HostProcess.Environment;
      const startup = LinuxDesktop.LinuxDesktop.pipe(
        Effect.provide(LinuxDesktop.layer),
        Effect.provideService(HostProcess.Environment, { XDG_RUNTIME_DIR: root }),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("recovery spawned a command"),
        }),
      );
      const owner = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const child = NodeChildProcess.spawn(
            BUN_EXECUTABLE ?? "bun",
            [
              NodeURL.fileURLToPath(new URL("testing/desktopHome.fixture.ts", import.meta.url)),
              root,
              stateDir,
            ],
            { stdio: ["ignore", "pipe", "inherit"] },
          );
          const ready = Promise.withResolvers<void>();
          const exited = Promise.withResolvers<void>();
          child.stdout.once("data", () => ready.resolve());
          child.once("error", (error) => {
            ready.reject(error);
            exited.resolve();
          });
          child.once("exit", () => {
            ready.reject(new Error("desktop fixture exited before ready"));
            exited.resolve();
          });
          const stop = Effect.promise(async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await exited.promise;
          });
          return { ready: ready.promise, stop };
        }),
        (owner) => owner.stop,
      );
      yield* Effect.promise(() => owner.ready);
      const paths = new Map<string, string>();
      for (const entry of yield* fs.readDirectory(root)) {
        const home = path.join(root, entry);
        for (const file of yield* fs.readDirectory(home)) paths.set(file, home);
      }
      const stale = paths.get("stale")!;
      const socket = path.join(stale, "wayland-0");
      expect((yield* fs.lstat(socket)).type).toBe("Socket");
      yield* startup;
      expect(yield* fs.exists(socket)).toBe(true);
      const sameServer = yield* DesktopHomes.make(root, stateDir);
      assert(sameServer);
      const concurrent = yield* sameServer;
      assert(concurrent);
      yield* owner.stop;
      yield* DesktopHomes.make(root, stateDir + "-other");
      expect(yield* fs.exists(socket)).toBe(true);
      const unrelated = path.join(root, "iglo-desktop-unknown");
      yield* fs.makeDirectory(unrelated, { mode: 0o700 });
      const keep = path.join(unrelated, "keep");
      const empty = path.join(unrelated, "empty");
      yield* fs.writeFileString(empty, "");
      yield* fs.writeFileString(keep, "keep");
      yield* fs.symlink(unrelated, path.join(stale, "nested"));
      const linked = paths.get("linked")!;
      yield* fs.remove(linked, { recursive: true });
      yield* fs.symlink(unrelated, linked);
      const forged = paths.get("forged")!;
      const proof = path.join(
        forged,
        (yield* fs.readDirectory(forged)).find((name) => name.startsWith(".iglo-owner-"))!,
      );
      yield* fs.remove(proof);
      yield* fs.symlink(empty, proof);
      const replaced = paths.get("replaced")!;
      yield* fs.rename(replaced, path.join(root, "moved"));
      yield* fs.copy(path.join(root, "moved"), replaced);
      const allocate = yield* DesktopHomes.make(root, stateDir + "-live");
      assert(allocate);
      const live = yield* allocate;
      assert(live);
      yield* startup;
      expect(yield* fs.exists(stale)).toBe(false);
      for (const home of [live, concurrent, forged, replaced, paths.get("foreign")!])
        expect(yield* fs.exists(home)).toBe(true);
      expect((yield* fs.lstat(linked)).type).toBe("SymbolicLink");
      expect(yield* fs.readFileString(keep)).toBe("keep");
      expect(yield* fs.exists(empty)).toBe(true);
      const alias = path.join(root, "runtime-link");
      yield* fs.symlink(root, alias);
      expect(yield* DesktopHomes.make(alias, stateDir)).toBeUndefined();
      const clean = yield* Effect.scoped(allocate);
      assert(clean);
      expect(yield* fs.exists(clean)).toBe(false);
      const deep = path.join(root, "d".repeat(90));
      yield* fs.makeDirectory(deep, { mode: 0o700 });
      expect(yield* DesktopHomes.make(deep, stateDir)).toBeUndefined();
      const runtime = path.join(root, "rt");
      yield* fs.makeDirectory(runtime, { mode: 0o700 });
      const create = yield* DesktopHomes.make(runtime, stateDir);
      assert(create);
      yield* fs.remove(runtime);
      yield* fs.symlink(unrelated, runtime);
      expect(yield* create).toBeUndefined();
      expect(yield* fs.readDirectory(unrelated)).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "desktop-state-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});
