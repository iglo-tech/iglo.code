import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import * as ProcessRunner from "../processRunner.ts";
import { httpsPort, privateViewerUrl, localPort, proxy, viewerRoute } from "./TailRemote.ts";

export class DesktopError extends Schema.TaggedError<DesktopError>()("DesktopError", {
  reason: Schema.Literals(["unsupported", "command", "closed", "busy", "viewer", "denied"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return {
      unsupported:
        "Private desktops need Linux, systemd user scopes, Sway and XWayland. No host display was used.",
      command: "Desktop command failed to start or timed out.",
      closed: "This run has no active desktop. Start one first.",
      busy: "The TailRemote slot is occupied.",
      viewer: "Cannot verify a private TailRemote viewer.",
      denied: "A private desktop needs an active full-access thread in default mode.",
    }[this.reason];
  }
}

const isDesktopError = Schema.is(DesktopError);

export interface Display {
  readonly env: Readonly<Record<string, string>>;
  readonly sharedX11: boolean;
  readonly exited: Effect.Effect<void>;
}

export interface DesktopCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
}

export class LinuxDesktop extends Context.Service<
  LinuxDesktop,
  {
    readonly start: Effect.Effect<Display, DesktopError, Scope.Scope>;
    readonly run: (
      display: Display,
      input: DesktopCommand,
    ) => Effect.Effect<{ code: number | null; stdout: string; stderr: string }, DesktopError>;
    readonly launch: (
      display: Display,
      input: DesktopCommand,
    ) => Effect.Effect<void, DesktopError, Scope.Scope>;
    readonly share: (
      display: Display,
      ready: (url: string) => Effect.Effect<void>,
    ) => Effect.Effect<never, DesktopError, Scope.Scope>;
  }
>()("t3/desktop/LinuxDesktop") {}

const swayConfig = [
  "xwayland force",
  "output HEADLESS-1 mode 1280x800",
  'exec env > "$XDG_RUNTIME_DIR/ready.tmp" && mv "$XDG_RUNTIME_DIR/ready.tmp" "$XDG_RUNTIME_DIR/ready"',
].join("\n");

const make = Effect.gen(function* () {
  const agentScope = yield* AgentScope;
  const host = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const xwayland = resolveCommandPath("Xwayland", { env: host }).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.provideService(HostProcess.Platform, platform),
  );

  // systemd-run needs the user's runtime directory. Only replace it inside the agent scope.
  // Passing a threadId to wrap would replace the provider's own process tracking.
  const execute = Effect.fn("LinuxDesktop.execute")(function* (
    env: Readonly<Record<string, string>>,
    input: DesktopCommand,
    options?: Pick<ProcessRunner.ProcessRunInput, "onSpawn" | "onStdoutChunk" | "timeout">,
  ) {
    const wrapped = yield* agentScope.wrap({
      name: "desktop",
      command: "/usr/bin/setpriv",
      args: [
        "--pdeathsig",
        "KILL",
        "/usr/bin/env",
        "-i",
        ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
        input.command,
        ...input.args,
      ],
    });
    const unit = wrapped.unit;
    if (!unit) return yield* new DesktopError({ reason: "unsupported" });
    return yield* runner
      .run({
        command: wrapped.command,
        args: wrapped.args,
        cwd: input.cwd ?? env.HOME,
        maxOutputBytes: 32_768,
        outputMode: "truncate",
        truncatedMarker: "\n…",
        ...options,
      })
      .pipe(
        Effect.ensuring(agentScope.stop(unit)),
        Effect.mapError((cause) => new DesktopError({ reason: "command", cause })),
      );
  });

  const background = Effect.fn("LinuxDesktop.background")(function* (
    env: Readonly<Record<string, string>>,
    input: DesktopCommand,
    onStdoutChunk?: (chunk: Uint8Array) => void,
  ) {
    const spawned = yield* Deferred.make<void>();
    const fiber = yield* execute(env, input, {
      timeout: Duration.infinity,
      onSpawn: () => Deferred.doneUnsafe(spawned, Effect.void),
      onStdoutChunk,
    }).pipe(Effect.forkScoped);
    const exited = Fiber.await(fiber).pipe(Effect.asVoid);
    yield* Deferred.await(spawned).pipe(
      Effect.raceFirst(
        exited.pipe(Effect.andThen(Effect.fail(new DesktopError({ reason: "command" })))),
      ),
    );
    return exited;
  });

  const start = Effect.fn("LinuxDesktop.start")(
    function* () {
      if (platform !== "linux" || !host.XDG_RUNTIME_DIR)
        return yield* new DesktopError({ reason: "unsupported" });
      const binary = yield* xwayland;
      if (!binary) return yield* new DesktopError({ reason: "unsupported" });
      const home = yield* fs.makeTempDirectoryScoped({
        directory: host.XDG_RUNTIME_DIR,
        prefix: "iglo-desktop-",
      });
      const env = {
        PATH: host.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        HOME: home,
        XDG_RUNTIME_DIR: home,
        XDG_SESSION_TYPE: "wayland",
        XDG_CURRENT_DESKTOP: "sway",
        TMPDIR: home,
      };
      const config = path.join(home, "config");
      yield* fs.writeFileString(config, swayConfig);
      const exited = yield* background(
        {
          ...env,
          WLR_BACKENDS: "headless",
          WLR_RENDERER: "pixman",
          WLR_XWAYLAND: binary,
        },
        { command: "sway", args: ["-c", config] },
      );
      const read = fs.readFileString(path.join(home, "ready")).pipe(
        Effect.orElseSucceed(() => ""),
        Effect.flatMap((data) => {
          const WAYLAND_DISPLAY = /^WAYLAND_DISPLAY=(wayland-\d+)$/m.exec(data)?.[1];
          const DISPLAY = /^DISPLAY=(:\d+)$/m.exec(data)?.[1];
          const SWAYSOCK = /^SWAYSOCK=(.+)$/m.exec(data)?.[1];
          return WAYLAND_DISPLAY && DISPLAY && SWAYSOCK && path.dirname(SWAYSOCK) === home
            ? Effect.succeed({ ...env, WAYLAND_DISPLAY, DISPLAY, SWAYSOCK })
            : Effect.fail(new DesktopError({ reason: "unsupported" }));
        }),
        Effect.retry({ schedule: Schedule.spaced("50 millis") }),
        Effect.timeout("5 seconds"),
      );
      const display = yield* read.pipe(
        Effect.raceFirst(
          exited.pipe(Effect.andThen(Effect.fail(new DesktopError({ reason: "unsupported" })))),
        ),
      );
      const sharedX11 = yield* runner
        .run({
          command: "systemctl",
          args: ["--user", "is-active", "--quiet", "tailremote-x11.service"],
          timeout: "2 seconds",
        })
        .pipe(
          Effect.map((out) => out.code === 0),
          Effect.orElseSucceed(() => false),
        );
      return { env: display, sharedX11, exited };
    },
    Effect.mapError((cause) => new DesktopError({ reason: "unsupported", cause })),
  );

  const probe = Effect.fn("LinuxDesktop.probe")(function* (command: string, args: string[]) {
    const out = yield* runner
      .run({ command, args, timeout: "3 seconds", maxOutputBytes: 262144 })
      .pipe(Effect.mapError((cause) => new DesktopError({ reason: "viewer", cause })));
    if (out.code !== 0) return yield* new DesktopError({ reason: "viewer" });
    return out.stdout;
  });
  const route = probe("tailscale", ["serve", "status", "--json"]).pipe(Effect.map(viewerRoute));
  const healthy = probe("curl", ["-q", "--noproxy", "*", "-fsS", `${proxy}/api/status`]).pipe(
    Effect.map(privateViewerUrl),
    Effect.filterOrFail(
      (url) => url !== null,
      () => new DesktopError({ reason: "viewer" }),
    ),
  );
  const share = Effect.fn("LinuxDesktop.share")(
    function* (display: Display, ready: (url: string) => Effect.Effect<void>) {
      const before = yield* route;
      if (before !== "free")
        return yield* new DesktopError({ reason: before === "unsafe" ? "viewer" : "busy" });
      // The host's saved Direct setting would also open a LAN listener.
      const home = yield* fs.makeTempDirectoryScoped({
        directory: display.env.XDG_RUNTIME_DIR,
        prefix: "viewer-",
      });
      let banner = "";
      const listening = yield* Deferred.make<void>();
      const lost = Effect.fail(new DesktopError({ reason: "viewer" }));
      const viewer = yield* background(
        { ...display.env, HOME: home, TAILREMOTE_BACKEND: "wayland" },
        {
          command: "tailremote",
          args: [
            "up",
            "--no-serve",
            "--port",
            String(localPort),
            "--https-port",
            String(httpsPort),
          ],
        },
        (chunk) => {
          if (banner.length >= 4096 || Deferred.isDoneUnsafe(listening)) return;
          banner += new TextDecoder().decode(chunk);
          if (banner.includes(`Local HTTP: ${proxy}\n`))
            Deferred.doneUnsafe(listening, Effect.void);
        },
      );
      const serve = Effect.gen(function* () {
        yield* Deferred.await(listening).pipe(Effect.timeout("10 seconds"));
        const expected = yield* healthy;
        const serving = yield* background(
          { PATH: display.env.PATH!, HOME: home },
          {
            command: "tailscale",
            args: ["serve", `--https=${httpsPort}`, proxy],
          },
        );
        const checkRoute = route.pipe(
          Effect.flatMap((value) => (typeof value === "object" ? Effect.succeed(value.url) : lost)),
        );
        const monitor = Effect.gen(function* () {
          const url = yield* checkRoute.pipe(
            Effect.retry({ schedule: Schedule.spaced("150 millis") }),
            Effect.timeout("5 seconds"),
          );
          if (url !== expected) return yield* lost;
          yield* ready(url);
          return yield* Effect.forever(
            Effect.gen(function* () {
              yield* Effect.sleep("3 seconds");
              if ((yield* checkRoute) !== url || (yield* healthy) !== url) return yield* lost;
            }),
          );
        });
        return yield* monitor.pipe(Effect.raceFirst(serving.pipe(Effect.andThen(lost))));
      });
      return yield* serve.pipe(Effect.raceFirst(viewer.pipe(Effect.andThen(lost))));
    },
    Effect.mapError((cause) =>
      isDesktopError(cause) ? cause : new DesktopError({ reason: "viewer", cause }),
    ),
  );

  return LinuxDesktop.of({
    start: start(),
    launch: Effect.fn("LinuxDesktop.launch")((display, input) =>
      background(display.env, input).pipe(Effect.asVoid),
    ),
    run: Effect.fn("LinuxDesktop.run")((display, input) =>
      execute(display.env, input).pipe(
        Effect.map(({ code, stdout, stderr }) => ({ code, stdout, stderr })),
      ),
    ),
    share,
  });
});

export const layer = Layer.effect(LinuxDesktop, make);
