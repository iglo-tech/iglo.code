import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as CliError from "effect/cli/CliError";

import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runServer } from "../serverStartup.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";
import { maybeOfferFirstRunImport } from "./importT3.ts";
import { markServerRunning } from "./serverStop.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(
  function* (
    flags: CliServerFlags,
    options?: {
      readonly startupPresentation?: ServerConfig.StartupPresentation;
      readonly forceAutoBootstrapProjectFromCwd?: boolean;
      readonly rejectRunningServer?: boolean;
    },
  ) {
    // First: a supervisor can also stop the server while it is still starting.
    yield* markServerRunning;
    const platform = yield* HostProcess.Platform;
    // Before config resolution, which claims a port and creates directories. serverStartup.ts loads
    // the application later, while the login shell runs. Windows has no login shell to wait for, and
    // loading modules beside its registry PATH read can use up that read's timeout.
    const [DatabaseMaintenance] = yield* Effect.promise(() =>
      Promise.all([
        import("../persistence/DatabaseMaintenance.ts"),
        platform === "win32" ? import("../server.ts") : undefined,
      ]),
    );
    const logLevel = yield* GlobalFlag.LogLevel;
    const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
    const config = yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort });
    // Stored project roots are trimmed, so bootstrapping here could open a sibling instead.
    if (config.autoBootstrapProjectFromCwd && config.cwd !== config.cwd.trimEnd()) {
      return yield* new CliError.UserError({
        cause:
          "Project paths cannot end in whitespace. Rename the folder or start iglo.code from another directory.",
      });
    }
    // The destination database appears during boot, so this is the last moment it is clean enough
    // to offer the one-time T3 Code import. A dev home (devUrl) or a desktop bootstrap start never
    // offers (throwaway sandbox; one-shot --bootstrap-fd pipe). Headless and non-TTY starts print
    // the one-line hint instead.
    const offer = yield* maybeOfferFirstRunImport({
      destinationHome: config.baseDir,
      destinationDatabasePath: config.dbPath,
      presentation:
        config.devUrl !== undefined || config.desktopBootstrapToken !== undefined
          ? "dev"
          : config.startupPresentation === "headless"
            ? "headless"
            : "interactive",
    });
    // Ctrl+C at the prompt exits without booting, so the ask-once offer survives to the next start.
    if (offer === "quit") return;
    // A successful import filled the home this config was resolved against; re-resolve so the
    // chosen port and the loaded settings come from the imported home, not the empty one. A hinted
    // (headless/non-TTY) start changes nothing on disk: do NOT re-resolve (the one-shot bootstrap fd
    // is already drained), just skip the cwd auto-bootstrap so the home stays importable.
    const activeConfig =
      offer === "imported"
        ? yield* resolveServerConfig(flags, logLevel, { ...options, selectAutomaticPort })
        : offer === "hinted"
          ? { ...config, autoBootstrapProjectFromCwd: false }
          : config;
    const run = Effect.raceFirst(
      DatabaseMaintenance.withReclaimOnExit(
        activeConfig,
        runServer.pipe(Effect.provideService(ServerConfig.ServerConfig, activeConfig)),
      ),
      awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
    );
    if (activeConfig.mode !== "desktop" || activeConfig.desktopBootstrapToken === undefined) {
      return yield* run;
    }
    return yield* stopOnLauncherLoss(run).pipe(
      Effect.catchTags({
        MigrationError: (cause) =>
          Effect.fail(cause.kind === "BadState" ? new IncompatibleDatabaseError({ cause }) : cause),
      }),
    );
  },
  Effect.provideService(References.LogToStderr, false),
);

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "iglo.code --help" for commands or an explicit path such as "iglo.code ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `iglo.code`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run iglo.code in this terminal, with no browser."),
  Command.withDescription(
    "Run iglo.code in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `iglo.code pair`. To set up access from your other devices, run `iglo.code up`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
