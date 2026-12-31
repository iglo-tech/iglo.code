import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentPreviewOpenUrl } from "@t3tools/contracts/environmentHttp";
import type { BrowserLinkTarget } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as PreviewBrowserHost from "../preview/PreviewBrowserHost.ts";
import { resolveBaseDir } from "../os-jank.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import {
  authLocationFlags,
  baseDirFlag,
  type CliAuthLocationFlags,
  resolveCliAuthConfig,
} from "./config.ts";
import { resolveRootCliCommand, resolveEntryPath } from "./invocation.ts";
import { serverClient } from "./runningServer.ts";
import { ThreadServerNotRunningError } from "./thread.ts";
import {
  linuxDesktop,
  LINUX_CLI,
  DESKTOP_CLI_DIRECTORY,
  desktopExecutable,
  desktopSetupNotice,
} from "../preview/ArdiaCli.ts";

export class BrowserSetupStepError extends Schema.TaggedError<BrowserSetupStepError>()(
  "BrowserSetupStepError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `Could not ${this.step}: ${this.detail}`;
  }
}

const runStep = Effect.fn("browserSetup.runStep")(function* (
  step: string,
  command: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner
    .exitCode(
      ChildProcess.make(command, args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }),
    )
    .pipe(Effect.mapError((cause) => new BrowserSetupStepError({ step, detail: String(cause) })));
  if (exitCode !== 0) {
    return yield* new BrowserSetupStepError({ step, detail: `${command} exited with ${exitCode}` });
  }
});

const ardiaSession = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const controlOn = Schema.is(Schema.Struct({ cliControl: Schema.Literal(true) }));
// Ardia refuses to let a program turn on its own control, and it rewrites its session file
// while running. Setup is run by the user, so it quits Ardia once and turns control on there.
export const enableMacControl = Effect.fn("browserSetup.enableMacControl")(function* (ardia: {
  readonly running: Effect.Effect<
    boolean,
    BrowserSetupStepError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
  readonly quit: Effect.Effect<
    void,
    BrowserSetupStepError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = (yield* HostProcess.Environment).HOME;
  if (!home)
    return yield* new BrowserSetupStepError({
      step: "enable Ardia control",
      detail: "HOME is unset.",
    });
  const root = path.join(home, "Library/Application Support/com.ardia.browser");
  const file = path.join(root, "session.json");
  const read = Effect.gen(function* () {
    if (!(yield* fs.exists(file))) return Option.none();
    return Option.some(
      yield* fs.readFileString(file).pipe(
        Effect.flatMap(Schema.decodeEffect(ardiaSession)),
        Effect.mapError(
          (cause) =>
            new BrowserSetupStepError({
              step: "enable Ardia control",
              detail: `Ardia's session file is unreadable (${cause.message}). Turn on Settings → Plugins → Command Line.`,
            }),
        ),
      ),
    );
  });
  const before = yield* read;
  if (Option.isSome(before) && controlOn(before.value.settings)) return;
  if (yield* ardia.running) {
    yield* Console.log(
      "Ardia quits once to turn on Command Line control. Confirm if Ardia asks before quitting.",
    );
    yield* ardia.quit;
    for (let waited = 0; yield* ardia.running; waited += 250) {
      if (waited >= 60_000)
        return yield* new BrowserSetupStepError({
          step: "quit Ardia",
          detail: "Ardia is still running. Quit it and run setup again.",
        });
      yield* Effect.sleep("250 millis");
    }
  }
  const session = yield* read;
  const current = Option.getOrElse(session, (): Record<string, unknown> => ({ version: 2 }));
  const settings = current.settings;
  const next = {
    ...current,
    settings: { ...(typeof settings === "object" ? settings : {}), cliControl: true },
  };
  yield* fs.makeDirectory(root, { recursive: true });
  const temp = file + ".iglo-setup";
  yield* fs.remove(temp, { force: true });
  yield* fs.writeFileString(temp, yield* Schema.encodeEffect(ardiaSession)(next), { mode: 0o600 });
  yield* fs.rename(temp, file);
});
const macArdia = {
  running: Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const answer = (yield* spawner
      .string(ChildProcess.make("osascript", ["-e", 'application "Ardia" is running']))
      .pipe(
        Effect.mapError(
          (cause) => new BrowserSetupStepError({ step: "check Ardia", detail: String(cause) }),
        ),
      )).trim();
    if (answer !== "true" && answer !== "false")
      return yield* new BrowserSetupStepError({
        step: "check Ardia",
        detail: "osascript could not tell whether Ardia is running.",
      });
    return answer === "true";
  }),
  quit: runStep("quit Ardia", "osascript", ["-e", 'tell application "Ardia" to quit']),
};

/** Under sudo, an unspecified home uses the invoking user's ~/.iglo.code. */
const setupBaseDir = Effect.fn("browserSetup.baseDir")(function* (explicit: Option.Option<string>) {
  const env = yield* HostProcess.Environment;
  const raw = Option.getOrUndefined(explicit) ?? env.IGLO_CODE_HOME;
  if (raw !== undefined || env.SUDO_USER === undefined) return yield* resolveBaseDir(raw);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const entry = yield* spawner
    .string(
      ChildProcess.make("getent", ["passwd", env.SUDO_USER], { stdin: "ignore", stderr: "ignore" }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
  const home = entry.trim().split(":")[5];
  const path = yield* Path.Path;
  return home ? path.join(home, ".iglo.code") : yield* resolveBaseDir(undefined);
});

// One `apt-cache policy` call for every name: each call loads the whole package cache, which takes about a second.
const aptOffered = Effect.fn("browserSetup.aptOffered")(function* (names: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const policy = yield* spawner
    .string(
      ChildProcess.make("apt-cache", ["policy", ...names], {
        stdin: "ignore",
        stderr: "ignore",
        env: { LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(Effect.orElseSucceed(() => ""));
  const offered = new Set<string>();
  let current: string | undefined;
  for (const line of policy.split("\n")) {
    const header = /^(\S+?)(?::\S+)?:$/.exec(line);
    if (header) {
      current = header[1];
      continue;
    }
    const candidate = /^\s+Candidate:\s*(\S+)/.exec(line)?.[1];
    if (current !== undefined && candidate !== undefined && candidate !== "(none)") {
      offered.add(current);
    }
  }
  return offered;
});

const installedBrowser = Effect.fn("browserSetup.installedBrowser")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "tools", PreviewBrowser.PREVIEW_BROWSER_TOOLS_DIRECTORY);
  // Shared homes can retain an older release. Check the one the server launches first.
  const release = PreviewBrowser.previewBrowserRelease("linux", yield* HostProcess.Architecture);
  const releaseLayout = release && PreviewBrowser.previewBrowserLayout(release.platform);
  if (release && releaseLayout) {
    const current = path.join(root, release.platform, release.version, releaseLayout.executable);
    if (yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))
      return Option.some(current);
  }
  for (const platform of yield* fs.readDirectoryEntries(root).pipe(
    Effect.map(directoryCandidateNames),
    Effect.orElseSucceed(() => []),
  )) {
    const layout = PreviewBrowser.previewBrowserLayout(platform);
    if (layout === null) continue;
    for (const version of yield* fs.readDirectoryEntries(path.join(root, platform)).pipe(
      Effect.map(directoryCandidateNames),
      Effect.orElseSucceed(() => []),
    )) {
      const executable = path.join(root, platform, version, layout.executable);
      if (yield* fs.exists(executable).pipe(Effect.orElseSucceed(() => false))) {
        return Option.some(executable);
      }
    }
  }
  return Option.none<string>();
});

/**
 * Chrome starts without fonts, but pages then render no text. Without
 * fontconfig there is no `fc-match` at all, which counts as no font.
 */
const fontAvailable = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const font = yield* spawner
    .string(
      ChildProcess.make("fc-match", ["--format=%{file}", "sans-serif"], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  return font.trim() !== "";
}).pipe(Effect.withSpan("browserSetup.fontAvailable"));

const FONT_PACKAGES = ["fontconfig", "fonts-liberation"];
const XVFB_PACKAGES = ["xvfb"];
const download = Effect.fn("browserSetup.download")(function* (
  directory: string,
  url: string,
  digest: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const file = path.join(directory, path.basename(url));
  yield* runStep("download Ardia", "curl", [
    "-q",
    "--fail",
    "--location",
    "--proto",
    "=https",
    "--retry",
    "2",
    "--output",
    file,
    url,
  ]);
  const hash = yield* spawner.string(
    (yield* HostProcess.Platform) === "darwin"
      ? ChildProcess.make("/usr/bin/shasum", ["-a", "256", file])
      : ChildProcess.make("sha256sum", [file]),
  );
  if (hash.split(" ")[0] !== digest)
    return yield* new BrowserSetupStepError({
      step: "verify Ardia",
      detail: "Release checksum mismatch.",
    });
  return file;
});
const linuxArchive = {
  url: "https://github.com/ardia-browser/plugins/releases/download/cli-v0.11.0/ardia-cli-0.11.0-linux-x64.tar.gz",
  digest: "2b1d92816ee2f6fe50765cc98eaa9713c27f70975ca14d627efc3d62905a54bb",
};
const desktopCli = Effect.fn("browserSetup.desktopCli")(function* (
  baseDir: Option.Option<string>,
  platform: "linux" | "darwin",
) {
  const fs = yield* FileSystem.FileSystem;
  const env = yield* HostProcess.Environment;
  const cli = (yield* Path.Path).join(env.HOME ?? "", ".local/bin/ardia");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const readVersion = (file: string) =>
    spawner.string(ChildProcess.make(file, ["--version"], { stderr: "ignore" })).pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => ""),
    );
  if (platform === "darwin" && !(yield* readVersion(cli)).trim())
    return yield* new BrowserSetupStepError({
      step: "enable Ardia control",
      detail: "Enable Command Line in Ardia → Settings → Plugins and run setup again.",
    });
  const home = yield* setupBaseDir(baseDir);
  const select = Effect.fn("browserSetup.selectCli")(function* () {
    return yield* Effect.tryPromise({
      try: () => desktopExecutable(home, { ...env }, true),
      catch: (cause) =>
        new BrowserSetupStepError({ step: "pin the desktop CLI", detail: String(cause) }),
    });
  });
  let selected = yield* select();
  if (!selected) {
    yield* Console.log(desktopSetupNotice);
    const path = yield* Path.Path;
    const tools = path.join(home, "tools");
    const target = path.join(tools, DESKTOP_CLI_DIRECTORY);
    const executable = path.join(target, "bin", "ardia");
    if (!(yield* fs.exists(executable))) {
      yield* fs.makeDirectory(tools, { recursive: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fs.makeTempDirectoryScoped({
            directory: tools,
            prefix: "ardia-",
          });
          const archive = yield* download(
            directory,
            platform === "linux"
              ? linuxArchive.url
              : "https://github.com/ardia-browser/plugins/releases/download/cli-v0.11.0/ardia-cli-0.11.0-macos-arm64.tar.gz",
            platform === "linux"
              ? linuxArchive.digest
              : "3a055ca1bcb70a1a7972e1d5d96e7a68b8209fb1a4ceef51d8fb7aef0286d3cf",
          );
          yield* runStep("extract the Ardia CLI", "tar", ["-xzf", archive, "-C", directory]);
          yield* fs.rename(path.join(directory, DESKTOP_CLI_DIRECTORY), target);
        }),
      );
    }
    selected = yield* select();
    if (!selected)
      return yield* new BrowserSetupStepError({
        step: "check the Ardia CLI",
        detail:
          "Expected Ardia CLI 0.11 or newer. Move " +
          target +
          " aside and run browser setup again.",
      });
  }
  return yield* Console.log(
    "Using " +
      selected +
      ". Keep Ardia running with Command Line enabled. If the CLI changed, restart the iglo.code service. " +
      desktopSetupNotice,
  );
});

export function linuxPackages(manager: string, desktop: boolean) {
  const base = ["curl", "ca-certificates", "tar"];
  const headless = desktop ? [] : ["fontconfig", "xdotool"];
  if (manager === "pacman")
    return [
      "-S",
      "--needed",
      "--noconfirm",
      ...base,
      "ffmpeg",
      ...headless,
      ...(desktop ? [] : ["xorg-server-xvfb", "mesa", "ttf-dejavu", "ttf-liberation"]),
    ];
  if (manager === "dnf")
    return [
      "install",
      "-y",
      ...base,
      "ffmpeg-free",
      ...headless,
      ...(desktop
        ? []
        : [
            "xorg-x11-server-Xvfb",
            "mesa-dri-drivers",
            "dejavu-sans-fonts",
            "dejavu-sans-mono-fonts",
            "liberation-fonts",
          ]),
    ];
  return [
    "install",
    "-y",
    "--no-install-recommends",
    ...base,
    "ffmpeg",
    ...headless,
    ...(desktop
      ? []
      : ["xvfb", "libgl1-mesa-dri", "fonts-dejavu-core", "fonts-dejavu-mono", "fonts-liberation"]),
  ];
}
const installArdia = Effect.fn("browserSetup.installArdia")(function* (desktop: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({
    directory: "/var/tmp",
    prefix: "iglo-ardia-",
  });
  const installed = yield* fs.exists("/usr/bin/ardia");
  const manager = yield* Effect.findFirst(["pacman", "dnf", "apt-get"], (name) =>
    fs.exists("/usr/bin/" + name),
  ).pipe(Effect.map(Option.getOrUndefined));
  if (!manager || (!installed && manager !== "apt-get"))
    return yield* new BrowserSetupStepError({
      step: "install Ardia",
      detail:
        "Install Ardia at /usr/bin/ardia, curl, ca-certificates, tar and ffmpeg" +
        (desktop
          ? " and run browser setup as your desktop user."
          : ", Xvfb, Mesa, fontconfig, DejaVu and Liberation fonts, and xdotool. Automatic setup supports apt-get, pacman and dnf. Install Ardia first on non-Debian systems."),
    });
  yield* runStep("install Ardia dependencies", manager, linuxPackages(manager, desktop));
  if (!installed) {
    const deb = yield* download(
      directory,
      "https://github.com/ardia-browser/ardia/releases/download/v0.2.51/Ardia-0.2.51-linux-x64.deb",
      "d3da3ed0809d3bd50cfc192069246a90842d68acd36a00168048cbf5c21e4a6b",
    );
    yield* runStep("install Ardia", "apt-get", ["install", "-y", deb]);
  }
  if (desktop) return;
  if (!(yield* fs.exists(LINUX_CLI))) {
    const archive = yield* download(directory, linuxArchive.url, linuxArchive.digest);
    yield* fs.makeDirectory("/opt/iglo-ardia", { recursive: true });
    yield* runStep("install the Ardia CLI", "tar", [
      "--no-same-owner",
      "-xzf",
      archive,
      "-C",
      "/opt/iglo-ardia",
    ]);
  }
  yield* runStep("check the Ardia CLI", LINUX_CLI, ["--version"]);
  yield* Console.log(
    "Ardia is installed. On a headless server the first window enables and approves the verified CLI. On a desktop enable Command Line in Ardia’s Plugins settings.",
  );
}, Effect.scoped);

const SANDBOX_UNVERIFIED =
  "Could not verify Chrome's sandbox. Try opening a browser tab as the iglo.code server user.";

// A profile on disk (even one loaded in a guest) doesn't prove the host permits Chrome's sandbox.
const checkSandbox = Effect.fn("browserSetup.checkSandbox")(function* (
  executable: string,
  sudoUser: string | undefined,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = ["--headless", "--dump-dom", "about:blank"];
  const child = yield* spawner.spawn(
    ChildProcess.make(
      sudoUser ? "runuser" : executable,
      sudoUser ? ["-u", sudoUser, "--", executable, ...args] : args,
      { stdin: "ignore", forceKillAfter: "2 seconds" },
    ),
  );
  const output = yield* child.all.pipe(Stream.decodeText(), Stream.mkString);
  if (output.includes(PreviewBrowserHost.NO_SANDBOX_SIGNATURE)) {
    return new PreviewBrowserHost.PreviewBrowserSandboxError({}).message;
  }
  const status = yield* child.exitStatus;
  return status._tag === "Exited" && status.code === 0
    ? "This host is ready for iglo.code's browser."
    : SANDBOX_UNVERIFIED;
});

const browserSetupCommand = Command.make("setup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription("Install Ardia and its CLI for the built-in browser."),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      if (platform === "darwin" && arch === "arm64") {
        const fs = yield* FileSystem.FileSystem;
        if (!(yield* fs.exists("/Applications/Ardia.app")))
          yield* runStep("install Ardia", "brew", ["install", "ardia-browser/tap/ardia"]);
        yield* runStep("install recording support", "brew", ["install", "ffmpeg"]);
        yield* enableMacControl(macArdia);
        yield* runStep("start Ardia", "open", ["-g", "-a", "Ardia"]);
        return yield* desktopCli(baseDir, platform);
      }
      if (platform !== "linux" || arch !== "x64")
        return yield* new BrowserSetupStepError({
          step: "install Ardia",
          detail: "Use Linux x86-64 or macOS Apple Silicon.",
        });
      const uid = yield* HostProcess.UserId;
      const env = yield* HostProcess.Environment;
      const sudo = uid === 0 && env.SUDO_USER && env.SUDO_UID && Number(env.SUDO_UID) > 0;
      const desktop = yield* Effect.promise(() =>
        linuxDesktop(env, sudo ? Number(env.SUDO_UID) : uid),
      );
      if (desktop) {
        const fs = yield* FileSystem.FileSystem;
        const ready = (yield* Effect.forEach(["ardia", "ffmpeg", "curl", "tar"], (name) =>
          fs.exists("/usr/bin/" + name),
        )).every(Boolean);
        if (!ready && uid === 0) yield* installArdia(true);
        if (sudo) {
          const entry = yield* resolveEntryPath;
          return yield* runStep("set up the desktop CLI", "runuser", [
            "-u",
            env.SUDO_USER!,
            "--",
            ...((yield* HostProcess.IsExecutable) ? [] : [yield* HostProcess.ExecutablePath]),
            entry,
            "browser",
            "setup",
            "--base-dir",
            yield* setupBaseDir(baseDir),
          ]);
        }
        if (ready || uid === 0) return yield* desktopCli(baseDir, "linux");
      }
      if (uid !== 0) {
        const command = yield* resolveRootCliCommand(
          "browser setup",
          Option.isSome(baseDir) ? ["--base-dir", baseDir.value] : [],
        );
        return yield* Console.log(
          (desktop
            ? "To install missing desktop browser dependencies, run "
            : "To install Ardia, its CLI, Xvfb, fonts and ffmpeg, run ") + command,
        );
      }
      yield* installArdia(false);
    }),
  ),
);

const renderSetupCommand = Command.make("render-setup", { baseDir: baseDirFlag }).pipe(
  Command.withDescription(
    "Set up this Linux host for iglo.code's browser: allow Chrome's sandbox and install its libraries, fonts, and Xvfb.",
  ),
  Command.withHandler(({ baseDir }) =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") {
        return yield* Console.log(
          "Nothing to set up: iglo.code's browser runs as is on this system.",
        );
      }
      const fs = yield* FileSystem.FileSystem;
      const isRoot = (yield* HostProcess.UserId) === 0;
      const env = yield* HostProcess.Environment;
      const baseDirPath = yield* setupBaseDir(baseDir);
      // sudo resets the environment, so a chosen home has to be on the command line.
      const setupCommand = yield* resolveRootCliCommand(
        "browser render-setup",
        Option.isSome(baseDir) || env.IGLO_CODE_HOME !== undefined
          ? ["--base-dir", baseDirPath]
          : [],
      );
      // Root, unless sudo came from another user, is likely the server's own account.
      const sudoUser = isRoot && env.SUDO_USER !== "root" ? env.SUDO_USER : undefined;
      const sandboxDisabled = PreviewBrowserHost.sandboxDisabled(env);
      // The kernel can lack a profile that is on disk, as on a host restored from an image,
      // and only root can read the loaded list, so root reloads it on every run.
      const needsProfile = yield* isRoot
        ? PreviewBrowserHost.usernsRestricted
        : PreviewBrowserHost.sandboxBlocked;
      const browser = yield* installedBrowser(baseDirPath);
      const missing = Option.isSome(browser)
        ? yield* PreviewBrowserHost.missingLibraries(browser.value)
        : [];
      const needsFonts = !(yield* fontAvailable);
      // The browser opens a real window, so a host without a display needs Xvfb for one.
      const xvfb = yield* PreviewBrowserHost.commandOnPath("Xvfb");
      const plan = PreviewBrowserHost.browserDisplayPlan({
        platform: "linux",
        env,
        xvfbInstalled: xvfb !== null,
      });
      const needsXvfb = plan.kind === "missing-xvfb";
      const hasApt = yield* fs.exists("/usr/bin/apt-get").pipe(Effect.orElseSucceed(() => false));

      if (!isRoot && (needsProfile || missing.length > 0 || needsFonts || needsXvfb)) {
        if (needsProfile) {
          yield* Console.log(
            `This host blocks the sandbox iglo.code's browser runs in. Setup installs an AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH} that allows it.`,
          );
        }
        if (missing.length > 0) {
          yield* Console.log(
            `iglo.code's browser is missing ${missing.join(", ")}; setup installs them.`,
          );
        }
        if (needsFonts) {
          yield* Console.log(
            "iglo.code's browser needs fontconfig and system fonts; setup installs them.",
          );
        }
        if (needsXvfb) {
          yield* Console.log(
            "iglo.code's browser opens a real window, and this host has no display; setup installs Xvfb for one.",
          );
        }
        return yield* Console.log(`\nThis needs root. Run:\n\n  ${setupCommand}\n`);
      }

      if (needsProfile) {
        // An existing profile may carry an administrator's edits, so it is reloaded as is.
        const profileOnDisk = yield* fs
          .exists(PreviewBrowserHost.APPARMOR_PROFILE_PATH)
          .pipe(Effect.orElseSucceed(() => false));
        if (!profileOnDisk) {
          yield* fs
            .writeFileString(
              PreviewBrowserHost.APPARMOR_PROFILE_PATH,
              PreviewBrowserHost.APPARMOR_PROFILE,
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new BrowserSetupStepError({
                    step: `write ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}`,
                    detail: cause.message,
                  }),
              ),
            );
        }
        yield* runStep("load the AppArmor profile", "apparmor_parser", [
          "-r",
          PreviewBrowserHost.APPARMOR_PROFILE_PATH,
        ]);
        yield* Console.log(
          `${profileOnDisk ? "Reloaded" : "Wrote and loaded"} the AppArmor profile at ${PreviewBrowserHost.APPARMOR_PROFILE_PATH}.`,
        );
      }

      // The profile from before the full-Chrome switch matches nothing; unload and drop it.
      if (
        yield* fs
          .exists(PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH)
          .pipe(Effect.orElseSucceed(() => false))
      ) {
        const unloaded = yield* runStep("unload the obsolete AppArmor profile", "apparmor_parser", [
          "-R",
          PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH,
        ]).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Console.log(
              `Could not unload ${PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH}: ${String(cause)}`,
            ).pipe(Effect.as(false)),
          ),
        );
        const removed = yield* fs.remove(PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH).pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Console.log(
              `Could not remove ${PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH}: ${String(cause)}`,
            ).pipe(Effect.as(false)),
          ),
        );
        if (unloaded && removed) {
          yield* Console.log(
            `Removed the obsolete AppArmor profile at ${PreviewBrowserHost.LEGACY_APPARMOR_PROFILE_PATH}.`,
          );
        }
      }

      if ((missing.length > 0 || needsFonts || needsXvfb) && !hasApt) {
        if (missing.length > 0) {
          yield* Console.log(
            `iglo.code's browser is missing ${missing.join(", ")}. Install them with your package manager, then run this again.`,
          );
        }
        if (needsFonts) {
          yield* Console.log(
            "iglo.code's browser needs fontconfig and system fonts. Install them with your package manager, then run this again.",
          );
        }
        if (needsXvfb) {
          yield* Console.log(
            "iglo.code's browser needs Xvfb for its window on this displayless host. Install it with your package manager, then run this again.",
          );
        }
        return;
      }
      if (missing.length > 0 || needsFonts || needsXvfb) {
        yield* runStep("refresh the package lists", "apt-get", ["update"]);
      }

      if (missing.length > 0) {
        const offered = yield* aptOffered(
          PreviewBrowserHost.DEBIAN_PACKAGES.filter((names) => names.length > 1).flat(),
        );
        const packages = PreviewBrowserHost.DEBIAN_PACKAGES.map(
          (names) => names.find((name) => offered.has(name)) ?? names[0]!,
        );
        yield* runStep("install the browser's libraries", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...packages,
        ]);
        yield* Console.log("Installed the browser's libraries.");
      }

      if (needsXvfb) {
        yield* runStep("install Xvfb for the browser's window", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...XVFB_PACKAGES,
        ]);
        yield* Console.log(
          "Installed Xvfb. The iglo.code server starts it on demand; no display needs configuring.",
        );
      }

      if (needsFonts) {
        yield* runStep("install the browser's fonts", "apt-get", [
          "install",
          "-y",
          "--no-install-recommends",
          ...FONT_PACKAGES,
        ]);
        if (!(yield* fontAvailable)) {
          return yield* Console.log(
            "Font packages are installed, but Fontconfig still finds no system font. Check its configuration and run setup again.",
          );
        }
        yield* Console.log(
          "Installed the browser's fonts. Restart the iglo.code server if browser tabs were already open.",
        );
      }

      if (isRoot && !sudoUser && !sandboxDisabled) {
        return yield* Console.log(new PreviewBrowserHost.PreviewBrowserRootError().message);
      }
      if (Option.isNone(browser)) {
        return yield* Console.log(
          "iglo.code's browser installs on first use. If it then reports missing libraries, run this again.",
        );
      }
      if (sandboxDisabled) {
        return yield* Console.log("Chrome's sandbox is disabled in this environment.");
      }
      const result = yield* checkSandbox(browser.value, sudoUser).pipe(
        Effect.scoped,
        Effect.timeout("15 seconds"),
        Effect.orElseSucceed(() => SANDBOX_UNVERIFIED),
      );
      yield* Console.log(result);
    }),
  ),
);

const isPreviewOpenUrl = Schema.is(EnvironmentPreviewOpenUrl);
// Past this the server may still open the page, so the fallback can show it twice.
const OPEN_IN_THREAD_TIMEOUT = "30 seconds";

/**
 * Opens `url` in the browser of the thread whose terminal runs this command. A page iglo.code's browser
 * can't take, a server that answers `"system"`, or a failure to reach it goes to this host's
 * browser. No path can confirm a page is shown, so it always prints the URL and succeeds.
 */
export const openBrowserUrl = Effect.fn("cli.browser.open")(function* <E1, R1, E2, R2>(input: {
  readonly url: string;
  readonly openInThread: (
    threadId: ThreadId,
    url: string,
  ) => Effect.Effect<BrowserLinkTarget, E1, R1>;
  readonly openOnHost: (url: string) => Effect.Effect<void, E2, R2>;
}) {
  const env = yield* HostProcess.Environment;
  const threadId = env[AGENT_THREAD_ENV]?.trim();
  if (threadId && isPreviewOpenUrl(input.url)) {
    const opened = yield* Effect.exit(input.openInThread(ThreadId.make(threadId), input.url));
    if (Exit.isSuccess(opened) && opened.value === "app") {
      return yield* Console.error(
        `Opened in iglo.code's browser. If the page does not load, use this URL: ${input.url}`,
      );
    }
  }
  // xdg-open hands URLs to $BROWSER, which is this command.
  const hostEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key.toUpperCase() !== "BROWSER"),
  );
  const launched = yield* Effect.exit(
    input.openOnHost(input.url).pipe(Effect.provideService(HostProcess.Environment, hostEnv)),
  );
  yield* Console.error(
    Exit.isSuccess(launched)
      ? `Opened in this host's default browser. If no page opens, use this URL: ${input.url}`
      : `No browser could open the page. Use this URL: ${input.url}`,
  );
});

const openInThread = Effect.fn("cli.browser.openInThread")(function* (
  flags: CliAuthLocationFlags,
  threadId: ThreadId,
  url: string,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  // Checked before the auth layer starts: that layer creates state, and no server means no state to use.
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
    Effect.provideService(References.MinimumLogLevel, "Error"),
  );
  if (Option.isNone(runtimeState)) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  return yield* Effect.gen(function* () {
    const client = yield* serverClient(runtimeState.value.origin, [AuthPreviewOperateScope]);
    const { target } = yield* client.preview.open({ headers: {}, payload: { threadId, url } });
    return target;
  }).pipe(
    Effect.timeout(OPEN_IN_THREAD_TIMEOUT),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "Error"),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
      ),
    ),
  );
});

const browserOpenCommand = Command.make("open", {
  ...authLocationFlags,
  url: Argument.String("url").pipe(Argument.withDescription("The page to open.")),
}).pipe(
  Command.withDescription(
    "Open a URL in the browser of the thread whose terminal runs this, or else in this host's browser.",
  ),
  Command.withHandler(({ url, ...flags }) =>
    Effect.gen(function* () {
      const launcher = yield* ExternalLauncher.ExternalLauncher;
      yield* openBrowserUrl({
        url,
        openInThread: (threadId, target) => openInThread(flags, threadId, target),
        openOnHost: launcher.launchBrowser,
      });
    }).pipe(Effect.provide(ExternalLauncher.layer)),
  ),
);

export const browserCommand = Command.make("browser").pipe(
  Command.withDescription("Open pages in iglo.code's browser and set it up on this host."),
  Command.withSubcommands([browserSetupCommand, renderSetupCommand, browserOpenCommand]),
);
