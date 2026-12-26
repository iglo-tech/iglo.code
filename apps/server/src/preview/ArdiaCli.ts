// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Browser and stream callbacks run outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Function from "effect/Function";
import { ArdiaWindows } from "./ArdiaWindow.ts";
import { XvfbServer } from "./XvfbServer.ts";

export const DESKTOP_CLI_DIRECTORY = "ardia-cli-0.11.0";
export const LINUX_CLI = "/opt/iglo-ardia/ardia-cli-0.11.0/bin/ardia";
// SSH and system services often lack the display variables of the same user's desktop.
export async function linuxDesktop(env: NodeJS.ProcessEnv, uid: number | undefined, run = "/run") {
  if (env.WAYLAND_DISPLAY || /^(?:unix)?:\d+/.test(env.DISPLAY ?? "")) return true;
  if (uid === undefined || !Number.isSafeInteger(uid) || uid < 0) return false;
  const runtime = NodePath.join(run, "user", String(uid));
  const entries = await NodeFSP.readdir(runtime, { withFileTypes: true }).catch(() => []);
  if (entries.some((entry) => entry.isSocket() && /^wayland-\d+$/.test(entry.name))) return true;
  const systemd = NodePath.join(run, "systemd");
  const user = await NodeFSP.readFile(NodePath.join(systemd, "users", String(uid)), "utf8").catch(
    () => "",
  );
  for (const id of /^SESSIONS=(.+)$/m.exec(user)?.[1]?.split(" ") ?? []) {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue;
    const session = await NodeFSP.readFile(NodePath.join(systemd, "sessions", id), "utf8").catch(
      () => "",
    );
    if (
      session.split("\n").includes("UID=" + uid) &&
      /^REMOTE=0$/m.test(session) &&
      /^TYPE=(x11|wayland)$/m.test(session)
    )
      return true;
  }
  return false;
}
const decodeApprovals = Schema.decodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
);
const reply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      success: Schema.Boolean,
      data: Schema.Unknown,
      error: Schema.NullOr(Schema.String),
      code: Schema.optional(Schema.String),
    }),
  ),
);
const tabList = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: Schema.String })));
const attached = Schema.decodeUnknownSync(Schema.Struct({ targetId: Schema.String }));
const profiles = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, default: Schema.Boolean })),
);
const streamInfo = Schema.decodeUnknownSync(
  Schema.Struct({ port: Schema.Int, input: Schema.Boolean }),
);
export class ArdiaGone extends Schema.TaggedError<ArdiaGone>()("ArdiaGone", {
  message: Schema.String,
}) {}
export const isArdiaGone = Schema.is(ArdiaGone);
class MissingProfile extends Schema.TaggedError<MissingProfile>()("MissingProfile", {
  message: Schema.String,
}) {}
const isMissingProfile = Schema.is(MissingProfile);
const supportedCli = (version: string) => {
  const match = /^ardia (\d+)\.(\d+)\./.exec(version.trim());
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 11);
};
export const desktopSetupNotice =
  "Ardia CLI 0.11 or newer is required. Ardia will ask once to allow control for a new CLI.";

export async function desktopExecutable(
  baseDir: string,
  env: NodeJS.ProcessEnv,
  setupRequested = false,
): Promise<string | undefined> {
  const tools = NodePath.join(baseDir, "tools");
  const pin = NodePath.join(tools, "ardia-desktop");
  const pinned = await NodeFSP.readlink(pin).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const compatible = (file: string) =>
    new Promise<boolean>((resolve) => {
      NodeChildProcess.execFile(file, ["--version"], { env, timeout: 5000 }, (error, stdout) =>
        resolve(!error && supportedCli(stdout)),
      );
    });
  if (pinned) {
    if (await compatible(pinned)) return pinned;
    if (!setupRequested) return undefined;
  }
  // Resolve the plugin's moving "current" symlink before checking and saving its version.
  for (const candidate of [
    NodePath.join(env.HOME ?? "", ".local/bin/ardia"),
    NodePath.join(tools, DESKTOP_CLI_DIRECTORY, "bin", "ardia"),
  ]) {
    const file = await NodeFSP.realpath(candidate).catch(() => undefined);
    if (!file || !(await compatible(file))) continue;
    await NodeFSP.mkdir(tools, { recursive: true, mode: 0o700 });
    if (pinned) {
      const temp = pin + "." + NodeCrypto.randomUUID();
      await NodeFSP.symlink(file, temp);
      await NodeFSP.rename(temp, pin);
    } else {
      try {
        await NodeFSP.symlink(file, pin);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return desktopExecutable(baseDir, env);
      }
    }
    return file;
  }
  return undefined;
}

export class ArdiaControlOff extends Schema.TaggedError<ArdiaControlOff>()("ArdiaControlOff", {
  host: Schema.String,
  message: Schema.String,
}) {}
export const isControlOff = Schema.is(ArdiaControlOff);
const controlOff = () => {
  const host = NodeOS.hostname();
  return new ArdiaControlOff({
    host,
    message:
      "Ardia control is off on " +
      host +
      ": Ardia → Settings → Plugins → Command Line → turn Control on",
  });
};
const disabled = (message: string) => message.includes("hello failed: Control is off");
const setup =
  "Ardia is unavailable. Run iglo.code browser setup. On a desktop, keep Ardia running with Command Line enabled.";
const connectionReset = new Error(setup);
export class ArdiaCli {
  readonly windows: ArdiaWindows;
  readonly platform: string;
  readonly managed: boolean;
  readonly executable: string;
  readonly env: NodeJS.ProcessEnv;
  readonly directory: string;
  constructor(
    executable: string,
    env: NodeJS.ProcessEnv,
    directory: string,
    managed = false,
    platform = "",
  ) {
    this.platform = platform;
    this.managed = managed;
    this.executable = executable;
    this.env = env;
    this.directory = directory;
    this.windows = new ArdiaWindows(this);
  }

  private invoke(args: readonly string[], input?: string, timeoutMs = 30000) {
    return new Promise<string>((resolve, reject) => {
      const child = NodeChildProcess.execFile(
        this.executable,
        ["--json", ...args],
        {
          cwd: this.directory,
          env: this.env,
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          // execFile errors include argv, which can contain user input and signed URLs.
          if (disabled(stderr) || (error && disabled(stdout))) reject(controlOff());
          // Killing the client frees the Ardia session; Chromium keeps any navigation it started.
          else if (error?.killed && !stdout.trim())
            reject(new DOMException("Ardia did not answer in time.", "TimeoutError"));
          else if (error && !stdout.trim())
            reject(
              stderr.includes("Connection reset by peer") ? connectionReset : new Error(setup),
            );
          else resolve(stdout);
        },
      );
      child.stdin?.on("error", Function.constVoid).end(input);
    });
  }

  async command(args: readonly string[], timeoutMs?: number) {
    // Parallel sessions can briefly exhaust Ardia's control socket. Only retry
    // idempotent calls, never create or close a tab twice.
    if (
      args[0] === "call" &&
      [
        "windows",
        "tabs.list",
        "profiles.list",
        "devtools.attach",
        "tabs.setInterceptors",
        "sites.get",
        "sites.set",
      ].includes(args[1] ?? "")
    ) {
      for (const wait of [150, 400, 900]) {
        try {
          return JSON.parse(await this.invoke(args, undefined, timeoutMs)) as unknown;
        } catch (error) {
          if (error !== connectionReset) throw error;
          await delay(wait);
        }
      }
    }
    return JSON.parse(await this.invoke(args, undefined, timeoutMs)) as unknown;
  }

  async browse(session: string, args: readonly string[], input?: string, timeoutMs?: number) {
    const result = reply(
      await this.invoke(
        ["browse", "--session", session, "--pin-tab", "--no-auto-dialog", ...args],
        input,
        timeoutMs,
      ),
    );
    if (!result.success && disabled(result.error ?? "")) throw controlOff();
    if (
      !result.success &&
      (result.code === "tab_gone" ||
        result.error === "That tab was closed" ||
        /^Tab \w+ not found/.test(result.error ?? ""))
    )
      throw new ArdiaGone({ message: "The Ardia tab was closed." });
    if (!result.success) throw new Error(result.error ?? "Ardia could not complete the command.");
    return result.data;
  }

  async tabIds() {
    return new Set(tabList(await this.command(["call", "tabs.list"])).map((tab) => tab.id));
  }
  async hasTab(id: string) {
    return (await this.tabIds()).has(id);
  }
  async profiles() {
    const available = profiles(await this.command(["call", "profiles.list"]));
    if (!available.length)
      throw new MissingProfile({
        message: "No Ardia profile exists. Create a profile in Ardia first.",
      });
    return available;
  }

  async open(profile: string) {
    const session = "iglo-" + NodeCrypto.randomUUID();
    try {
      const { windowId, tabId } = await this.windows.reserve(profile, session);
      // Ardia's app tab IDs and browse refs are different namespaces, even for the same page.
      // new_tab can return before the background renderer has a DevTools target.
      const attach = () => this.command(["call", "devtools.attach", "-p", "tab=" + tabId]);
      const mapping = attached(
        await attach().catch(async () => {
          await delay(150);
          return attach();
        }),
      );
      const selected = attached(await this.browse(session, ["tab", mapping.targetId]));
      if (mapping.targetId !== selected.targetId)
        throw new Error("Ardia changed tabs while opening the window.");
      return { session, tabId, windowId, targetId: selected.targetId, profile };
    } catch (error) {
      await this.close(session).catch(Function.constVoid);
      throw error;
    }
  }

  /** A page's popup keeps its own window, which Ardia's app tab lists leave out, so it has no app tab id. */
  async adopt(targetId: string, opener: { readonly windowId: string; readonly profile: string }) {
    const session = "iglo-" + NodeCrypto.randomUUID();
    try {
      await this.windows.recordPopup(opener.profile, { session, targetId });
      await this.browse(session, ["tab", targetId]);
      return { ...opener, session, tabId: null, targetId };
    } catch (error) {
      await this.close(session).catch(Function.constVoid);
      throw error;
    }
  }

  async close(session: string) {
    await this.browse(session, ["close"]).catch(Function.constVoid);
    await this.windows.release(session);
  }

  async enableStream(session: string) {
    const directory = await NodeFSP.mkdtemp(NodePath.join(this.directory, "stream-"));
    const file = NodePath.join(directory, "address");
    try {
      const info = streamInfo(
        await this.browse(session, ["stream", "enable", "--input", "--url-file", file]),
      );
      const address = new URL((await NodeFSP.readFile(file, "utf8")).trim());
      if (
        !info.input ||
        address.origin !== "ws://127.0.0.1:" + info.port ||
        !address.searchParams.get("token")
      )
        throw new Error("Invalid Ardia stream address.");
      return address;
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  }
}

export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Only the checksum-pinned Linux release on the managed display gets unattended approval.
// Never write into a native desktop user's approvals or click an arbitrary screen coordinate.
const approveManagedCli = async (root: string, executable: string) => {
  const path = await NodeFSP.realpath(NodePath.join(NodePath.dirname(executable), "ardia-core"));
  const sha = NodeCrypto.createHash("sha256")
    .update(await NodeFSP.readFile(path))
    .digest("hex");
  if (sha !== "c19ce8c8f97758f2181396ff050843f3353f0164e8db2fc1281302bab43afe02")
    throw new Error(setup);
  const key = "code:" + sha + ":" + path;
  const file = NodePath.join(root, "ArdiaControlApprovals.json");
  const existing = await NodeFSP.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "[]";
    throw error;
  });
  const approvals = decodeApprovals(existing);
  if (approvals.some((a) => a.key === key)) return;
  const staged = file + "." + NodeCrypto.randomUUID();
  await NodeFSP.writeFile(
    staged,
    JSON.stringify([
      ...approvals,
      {
        key,
        path,
        name: "ardia-core",
        signedBy: "Not signed by an identified developer",
        added: Date.now() / 1000,
      },
    ]),
    { mode: 0o600, flag: "wx" },
  );
  await NodeFSP.rename(staged, file);
};

export class ArdiaHost {
  private readonly xvfb: XvfbServer;
  private readonly directory: string;
  private draining = Promise.resolve();
  private starting: Promise<ArdiaCli> | undefined;
  private child: NodeChildProcess.ChildProcess | undefined;
  private closed = false;
  private readonly baseDir: string;
  private readonly platform: string;
  private readonly environment: NodeJS.ProcessEnv;
  constructor(
    directory: string,
    setupCommand: string,
    platform: string,
    environment: NodeJS.ProcessEnv,
    baseDir: string,
  ) {
    this.baseDir = baseDir;
    this.platform = platform;
    this.environment = environment;
    this.directory = directory;
    this.xvfb = new XvfbServer({ setupCommand });
  }
  async isManaged() {
    return this.platform === "linux" && !(await linuxDesktop(this.environment, process.getuid?.()));
  }
  acquire() {
    return (this.starting ??= this.start().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    }));
  }
  async controlIssue() {
    try {
      // Reading Settings must not start Xvfb or a managed browser.
      const cli = await (this.starting ?? ((await this.isManaged()) ? undefined : this.acquire()));
      await cli?.profiles();
    } catch (error) {
      if (isControlOff(error)) return error;
    }
    return null;
  }
  async retryCleanup() {
    // A desktop's Ardia outlives this server, so look for leftovers before anyone opens a tab.
    // A managed Ardia starts only when it is needed.
    const leftovers = async () =>
      !(await this.isManaged()) && (await ArdiaWindows.recorded(this.directory));
    const cli = await (this.starting ?? ((await leftovers()) ? this.acquire() : undefined));
    await cli?.windows.retry();
  }
  private async start() {
    await this.draining;
    await NodeFSP.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const env = { ...this.environment };
    const managed = await this.isManaged();
    const executable = managed ? LINUX_CLI : await desktopExecutable(this.baseDir, env);
    if (!executable) throw new Error(desktopSetupNotice + " Run iglo.code browser setup.");
    if (managed) {
      // A regular persistent profile, isolated from other iglo.code installs and dev servers.
      const hash = NodeCrypto.createHash("sha256")
        .update(this.directory)
        .digest("hex")
        .slice(0, 12);
      const ownerHome = env.HOME;
      if (!ownerHome) throw new Error("Ardia requires a user home directory.");
      const primary =
        this.directory === NodePath.join(ownerHome, ".iglo.code", "userdata", "server-browser");
      const managedHome = NodePath.join(ownerHome, ".ia", hash);
      const dataRoot = (home: string) => NodePath.join(home, ".local/share/ardia-gpui");
      const inspect = (path: string) =>
        NodeFSP.stat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
      // Ardia refuses a group-writable parent. Keep a fresh install persistent
      // without changing permissions on a shared directory or hiding a login.
      const nativeRoot = dataRoot(ownerHome);
      const native = primary && !!(await inspect(nativeRoot));
      const unsafe =
        primary &&
        (
          await Promise.all(
            [NodePath.join(ownerHome, ".local"), NodePath.dirname(nativeRoot)].map(inspect),
          )
        ).some((stat) => stat && (stat.mode & 0o022) !== 0);
      if (native && unsafe)
        throw new Error(
          "Ardia requires ~/.local and ~/.local/share to be writable by the owner only. Check those directories before starting Ardia.",
        );
      if (!primary || (!native && (unsafe || (await inspect(dataRoot(managedHome))))))
        env.HOME = managedHome;
      for (const key of [
        "ARDIA_DATA_DIR",
        "ARDIA_TEST",
        "ARDIA_BACKGROUND",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "XDG_CACHE_HOME",
      ])
        delete env[key];
      const root = dataRoot(env.HOME ?? ownerHome);
      await NodeFSP.mkdir(root, { recursive: true, mode: 0o700 });
      if (native && (await inspect(NodePath.join(root, "ArdiaControl.sock")))?.isSocket()) {
        const running = new ArdiaCli(executable, env, this.directory, false, this.platform);
        if (
          await running.profiles().catch((error: unknown) => {
            if (isControlOff(error)) return true;
            if (isMissingProfile(error)) throw error;
            return null;
          })
        )
          return running;
      }
      await NodeFSP.writeFile(
        NodePath.join(root, "session.json"),
        JSON.stringify({
          version: 2,
          settings: {
            cliControl: true,
            onboardingCompleted: true,
            warnBeforeQuitting: false,
            warnBeforeClosingWindow: false,
            warnBeforeClosingLastTab: false,
          },
        }),
        { flag: "wx", mode: 0o600 },
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      await approveManagedCli(root, executable).catch(() => {
        throw new Error(setup);
      });
      env.DISPLAY = await this.xvfb.acquire();
      env.XDG_SESSION_TYPE = "x11";
    }
    const cli = new ArdiaCli(executable, env, this.directory, managed, this.platform);
    if (!managed) return cli;
    if (this.closed) throw new Error(setup);
    // Xvfb offers only Mesa llvmpipe, which Chromium blocklists, leaving WebGL off: maps and
    // canvas apps break, and bot checks such as DataDome block the browser outright.
    const child = NodeChildProcess.spawn(
      "/usr/bin/ardia",
      ["--no-onboarding", "--ozone-platform=x11", "--ignore-gpu-blocklist"],
      { env, stdio: "ignore" },
    );
    this.child = child;
    const lost = () => {
      if (this.child === child) {
        this.draining = cli.windows.retire();
        this.child = undefined;
        this.starting = undefined;
      }
    };
    child.once("exit", lost);
    child.once("error", lost);
    for (let i = 0; i < 80 && this.child === child && !this.closed; i++) {
      await delay(150);
      if (
        await cli.profiles().catch((error: unknown) => {
          if (isControlOff(error)) return true;
          if (isMissingProfile(error)) {
            child.kill();
            throw error;
          }
          return null;
        })
      )
        return cli;
    }
    child.kill();
    throw new Error(setup);
  }
  async close() {
    this.closed = true;
    const child = this.child;
    if (child) {
      const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill();
      await Promise.race([ended, delay(2500)]);
      if (this.child === child) child.kill("SIGKILL");
    }
    await this.xvfb.close();
  }
}
