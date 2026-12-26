import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ProcessRunner from "../processRunner.ts";
import * as LinuxDesktop from "./LinuxDesktop.ts";

const output = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  code: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

it.effect("an unsupported host never uses an inherited display or launches a viewer", () =>
  Effect.gen(function* () {
    const host = yield* LinuxDesktop.LinuxDesktop;
    expect((yield* host.start.pipe(Effect.flip)).reason).toBe("unsupported");
  }).pipe(
    Effect.provide(LinuxDesktop.layer),
    Effect.provideService(HostProcess.Environment, { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () => Effect.die("unexpected process"),
    }),
    Effect.provide(NodeServices.layer),
  ),
);

it.effect("a viewer fails closed before serving X11 and when a verified route changes scope", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const env = {
      PATH: "/usr/bin",
      HOME: dir,
      XDG_RUNTIME_DIR: dir,
      WAYLAND_DISPLAY: "wayland-1",
      DISPLAY: ":5",
    };
    const display = { env, exited: Effect.never, sharedX11: true };
    const running = new Set<string>();
    const address = "lab.example.ts.net:17443";
    let x11 = true;
    let advertised = address;
    let funnel = false;
    const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
      Effect.gen(function* () {
        if (input.command === "tailscale") {
          expect(input.args).toEqual(["serve", "status", "--json"]);
          return output(
            running.has("serve")
              ? JSON.stringify({
                  Foreground: {
                    one: {
                      TCP: { 17443: { HTTPS: true } },
                      Web: {
                        [address]: { Handlers: { "/": { Proxy: "http://127.0.0.1:17442" } } },
                      },
                    },
                  },
                  AllowFunnel: { [address]: funnel },
                })
              : "null",
          );
        }
        if (input.command === "curl")
          return output(
            JSON.stringify({
              backend: x11 ? "x11" : "wayland",
              networkError: "",
              url: `https://${advertised}`,
              direct: { enabled: false },
              screenRecording: true,
              displays: [{ id: "HEADLESS-1" }],
            }),
          );
        expect(input.command).toBe("scoped");
        const viewer = input.args.includes("tailremote");
        if (viewer) {
          expect(input.args).toContain("WAYLAND_DISPLAY=wayland-1");
          expect(input.args).not.toContain("HOME=" + dir);
          expect(input.args.slice(-7)).toEqual([
            "tailremote",
            "up",
            "--no-serve",
            "--port",
            "17442",
            "--https-port",
            "17443",
          ]);
          input.onStdoutChunk?.(new TextEncoder().encode("  Local HTTP: http://127.0.0.1:17442\n"));
        } else {
          expect(x11).toBe(false);
          expect(input.args.slice(-4)).toEqual([
            "tailscale",
            "serve",
            "--https=17443",
            "http://127.0.0.1:17442",
          ]);
        }
        running.add(viewer ? "viewer" : "serve");
        input.onSpawn?.();
        return yield* Effect.never;
      });
    const check = Effect.gen(function* () {
      const host = yield* LinuxDesktop.LinuxDesktop;
      const ready = yield* Deferred.make<string>();
      const share = host
        .share(display, (url) => Deferred.succeed(ready, url).pipe(Effect.asVoid))
        .pipe(Effect.scoped, Effect.flip);
      expect((yield* share).reason).toBe("viewer");
      expect(running.size).toBe(0);
      expect(yield* Deferred.isDone(ready)).toBe(false);
      x11 = false;
      advertised = "another.example.ts.net:17443";
      expect((yield* share).reason).toBe("viewer");
      expect(yield* Deferred.isDone(ready)).toBe(false);
      expect(running.size).toBe(0);
      advertised = address;
      const fiber = yield* share.pipe(Effect.forkScoped);
      expect(yield* Deferred.await(ready)).toBe("https://lab.example.ts.net:17443/");
      expect(running.size).toBe(2);
      funnel = true;
      yield* TestClock.adjust("3 seconds");
      expect((yield* Fiber.join(fiber)).reason).toBe("viewer");
      expect(running.size).toBe(0);
    });
    yield* check.pipe(
      Effect.provide(LinuxDesktop.layer),
      Effect.provideService(ProcessRunner.ProcessRunner, { run }),
      Effect.provideService(AgentScope, {
        ...AgentScope.defaultValue(),
        wrap: ({ args }) =>
          Effect.succeed({
            command: "scoped",
            args,
            unit: args.includes("tailremote") ? "viewer" : "serve",
          }),
        stop: (unit) =>
          Effect.sync(() => {
            running.delete(unit);
          }),
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
