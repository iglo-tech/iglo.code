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

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as DesktopHomes from "./DesktopHomes.ts";

export class DesktopError extends Schema.TaggedError<DesktopError>()("DesktopError", {
  reason: Schema.Literals(["unsupported", "command", "closed", "busy", "denied"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return {
      unsupported:
        "Private desktops need Linux, systemd user scopes, Sway, XWayland, grim, wtype and xdotool. No host display was used.",
      command: "Desktop command failed to start or timed out.",
      closed: "This run has no active desktop. Start one first.",
      busy: "A human controls this desktop in Preview. Wait for them to release control.",
      denied: "A private desktop needs an active full-access thread in default mode.",
    }[this.reason];
  }
}

export interface Display {
  readonly env: Readonly<Record<string, string>>;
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
    readonly frame: (display: Display, scale: number) => Effect.Effect<Uint8Array, DesktopError>;
    readonly input: (
      display: Display,
      command: DesktopCommand & { stdin?: string },
    ) => Effect.Effect<void, DesktopError>;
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
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const allocate =
    platform === "linux" && host.XDG_RUNTIME_DIR
      ? yield* DesktopHomes.make(host.XDG_RUNTIME_DIR, stateDir).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
  const binaryPath = (command: string) =>
    resolveCommandPath(command, { env: host }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // systemd-run needs the user's runtime directory. Only replace it inside the agent scope.
  // Passing a threadId to wrap would replace the provider's own process tracking.
  const execute = Effect.fn("LinuxDesktop.execute")(function* (
    env: Readonly<Record<string, string>>,
    input: DesktopCommand,
    options?: Pick<
      ProcessRunner.ProcessRunInput,
      "onSpawn" | "onStdoutChunk" | "timeout" | "stdin" | "maxOutputBytes"
    >,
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
  ) {
    const spawned = yield* Deferred.make<void>();
    const fiber = yield* execute(env, input, {
      timeout: Duration.infinity,
      onSpawn: () => Deferred.doneUnsafe(spawned, Effect.void),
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
      if (!allocate) return yield* new DesktopError({ reason: "unsupported" });
      const binary = yield* binaryPath("Xwayland");
      if (
        !binary ||
        !(yield* binaryPath("grim")) ||
        !(yield* binaryPath("wtype")) ||
        !(yield* binaryPath("swaymsg"))
      )
        return yield* new DesktopError({ reason: "unsupported" });
      const home = yield* allocate;
      if (!home) return yield* new DesktopError({ reason: "unsupported" });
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
      // XWayland can consume the first synthetic keystroke initializing its keyboard.
      const keyboard = yield* execute(
        display,
        { command: "xdotool", args: ["key", "Shift_L"] },
        { timeout: "3 seconds" },
      );
      if (keyboard.code !== 0) return yield* new DesktopError({ reason: "unsupported" });
      return { env: display, exited };
    },
    Effect.mapError((cause) => new DesktopError({ reason: "unsupported", cause })),
  );

  return LinuxDesktop.of({
    input: Effect.fn("LinuxDesktop.input")(function* (display, command) {
      const out = yield* execute(display.env, command, {
        stdin: command.stdin,
        timeout: "5 seconds",
      });
      if (out.code !== 0) return yield* new DesktopError({ reason: "command" });
    }),
    frame: Effect.fn("LinuxDesktop.frame")(function* (display, scale) {
      const chunks: Uint8Array[] = [];
      const out = yield* execute(
        display.env,
        {
          command: "grim",
          args: ["-t", "png", "-l", "1", "-s", String(scale), "-o", "HEADLESS-1", "-c", "-"],
        },
        { timeout: "3 seconds", maxOutputBytes: 0, onStdoutChunk: (chunk) => chunks.push(chunk) },
      );
      if (out.code !== 0 || !chunks.length) return yield* new DesktopError({ reason: "command" });
      return Buffer.concat(chunks);
    }),
    start: start(),
    launch: Effect.fn("LinuxDesktop.launch")((display, input) =>
      background(display.env, input).pipe(Effect.asVoid),
    ),
    run: Effect.fn("LinuxDesktop.run")((display, input) =>
      execute(display.env, input).pipe(
        Effect.map(({ code, stdout, stderr }) => ({ code, stdout, stderr })),
      ),
    ),
  });
});

export const layer = Layer.effect(LinuxDesktop, make);
