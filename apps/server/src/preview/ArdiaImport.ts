// oxlint-disable effecttsgo/node-builtin-import -- Ardia and X11 are host processes, scoped to the managed display.
import { clickImportDialog, closeImportDialog } from "./ArdiaImportX11.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import { constVoid } from "effect/Function";
import type { BrowserImportAction, BrowserImportView, BrowserProfile } from "@t3tools/contracts";
import { delay, type ArdiaCli, type ArdiaHost } from "./ArdiaCli.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const stat = (path: string) =>
  NodeFSP.lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
// Chromium leaves hostname-PID symlinks after crashes. Never remove the original lock.
export async function legacyProfileBusy(directory: string) {
  const lock = NodePath.join(directory, "SingletonLock");
  const info = await stat(lock);
  if (!info) return false;
  if (!info.isSymbolicLink()) return true;
  const match = /^(.+)-([1-9]\d*)$/.exec(await NodeFSP.readlink(lock));
  if (!match || match[1] !== NodeOS.hostname()) return true;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid > 2147483647) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
const created = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, profile: Schema.String }),
);
type Source = { path: string; marker: string; profile: BrowserProfile };
type ImportSession = {
  owner: string;
  source: Source;
  cli: ArdiaCli;
  window: string;
  dialog: string;
  link: string;
  copy: string;
  frame: string;
  nonce: string;
  pid: number;
  last: number;
  closed: boolean;
};
const stageName = ".iglo-ardia-migration";
export async function recoverImport(directory: string, home: string) {
  const stage = NodePath.join(directory, stageName);
  if (!(await stat(stage))?.isDirectory()) return;
  const claim = NodePath.join(stage, "owner");
  if (!(await stat(claim))?.isFile()) return;
  const expected = NodePath.join(stage, "profile");
  const hash = NodeCrypto.createHash("sha256").update(directory).digest("hex").slice(0, 12);
  const link = await NodeFSP.readFile(claim, "utf8");
  if (
    ![home, NodePath.join(home, ".ia", hash)].some(
      (root) => link === NodePath.join(root, ".config/chromium"),
    )
  )
    return;
  if ((await NodeFSP.readlink(link).catch(() => null)) === expected) await NodeFSP.unlink(link);
  await NodeFSP.rm(stage, { recursive: true, force: true });
}
const hidden = { state: "hidden" } as const;
const failed = { state: "failed" } as const;

export async function legacySource(directory: string, profile: BrowserProfile) {
  const id = encodeURIComponent(profile.id).replace(/^\.{1,2}$/, (value) =>
    value.replaceAll(".", "%2E"),
  );
  const path = NodePath.join(directory, "profiles", id);
  const marker = NodePath.join(
    directory,
    "imported-" + NodeCrypto.createHash("sha256").update(profile.id).digest("hex"),
  );
  if (!id || !(await stat(path))?.isDirectory() || (await stat(marker))) return;
  if (!(await stat(NodePath.join(path, "Default", "Preferences")))?.isFile()) return;
  return { path, marker, profile };
}

export class ArdiaImport {
  private session: ImportSession | undefined;
  private readonly host: ArdiaHost;
  private readonly directory: string;
  private readonly selected: () => BrowserProfile;
  private readonly resolveProfile: (id: string) => Promise<string>;
  constructor(
    host: ArdiaHost,
    directory: string,
    selected: () => BrowserProfile,
    resolveProfile: (id: string) => Promise<string>,
  ) {
    this.host = host;
    this.directory = directory;
    this.selected = selected;
    this.resolveProfile = resolveProfile;
  }
  private async x(cli: ArdiaCli, ...args: string[]) {
    if (!this.host.managedPid || !cli.managed) throw new Error("Missing managed display");
    return (await exec("xdotool", args, { env: cli.env, timeout: 3000 })).stdout.trim();
  }
  private async windows(cli: ArdiaCli, kind: string) {
    const pid = this.host.managedPid;
    if (!pid) throw new Error("Missing Ardia process");
    const result = await this.x(
      cli,
      "search",
      "--onlyvisible",
      "--all",
      "--pid",
      String(pid),
      "--class",
      "^" + kind + "$",
    ).catch((error: NodeJS.ErrnoException) => {
      if (String(error.code) === "1") return "";
      throw error;
    });
    return result.split("\n").filter((value) => /^\d+$/.test(value));
  }
  private async discover(cli: ArdiaCli, kind: string, skip: string[] = []) {
    for (let i = 0; i < 30; i++) {
      const found = (await this.windows(cli, kind)).filter((id) => !skip.includes(id));
      if (found.length === 1) return found[0]!;
      if (found.length > 1) break;
      await delay(100);
    }
    throw new Error("Ardia did not open the expected window");
  }
  private async start(owner: string, source: Source) {
    const cli = await this.host.acquire();
    if (
      !cli.managed ||
      !cli.env.HOME ||
      !this.host.managedPid ||
      (await this.windows(cli, "ardia-import")).length
    )
      throw new Error("Import unavailable");
    const profile = await this.resolveProfile(source.profile.id);
    const link = NodePath.join(cli.env.HOME, ".config/chromium");
    if ((await stat(link)) || (await legacyProfileBusy(source.path)))
      throw new Error("Profile busy");
    await NodeFSP.mkdir(NodePath.dirname(link), { recursive: true, mode: 0o700 });
    const stage = NodePath.join(this.directory, stageName);
    await NodeFSP.mkdir(stage, { mode: 0o700 });
    const copy = NodePath.join(stage, "profile");
    await NodeFSP.writeFile(NodePath.join(stage, "owner"), link, { flag: "wx", mode: 0o600 });
    const session: ImportSession = {
      owner,
      source,
      cli,
      link,
      copy,
      window: "",
      dialog: "",
      frame: "",
      nonce: NodeCrypto.randomUUID(),
      pid: this.host.managedPid,
      last: performance.now(),
      closed: false,
    };
    this.session = session;
    try {
      // Discovery expects a Chromium user-data root. Never point it at the original or replace an existing Chromium installation.
      await NodeFSP.cp(source.path, copy, {
        recursive: true,
        filter: async (file) => {
          const info = await NodeFSP.lstat(file);
          return (
            (info.isFile() || info.isDirectory()) &&
            !["Cache", "Code Cache", "GPUCache", "Crashpad", "Service Worker"].includes(
              NodePath.basename(file),
            )
          );
        },
      });
      if (await legacyProfileBusy(source.path)) throw new Error("Profile busy");
      await NodeFSP.symlink(copy, link);
      const before = await this.windows(cli, "ardia");
      const target = created(
        await cli.command(["call", "windows.create", "--params", JSON.stringify({ profile })]),
      );
      session.window = target.id;
      if (target.profile !== profile) throw new Error("Profile mismatch");
      const window = await this.discover(cli, "ardia", before);
      await this.x(cli, "windowfocus", "--sync", window);
      await delay(450);
      const keys = async (...values: string[]) => {
        if ((await this.x(cli, "getwindowfocus")) !== window) throw new Error("Focus changed");
        await this.x(cli, "key", "--window", window, ...values);
      };
      // Ardia exposes Import Browser Data only through its native command bar.
      await keys("ctrl+t");
      await delay(550);
      await keys("i", "m", "p", "o", "r", "t");
      await delay(450);
      await keys("Down", "Return");
      session.dialog = await this.discover(cli, "ardia-import");
      await this.x(cli, "windowraise", session.dialog, "windowfocus", session.dialog);
      session.last = performance.now();
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private async release(s: ImportSession) {
    if (s.closed) return;
    const alive = this.host.managedPid === s.pid;
    if (
      alive &&
      s.dialog &&
      (await this.windows(s.cli, "ardia-import").catch(() => [] as string[])).includes(s.dialog)
    ) {
      try {
        closeImportDialog(s.cli.env.DISPLAY!, Number(s.dialog));
      } catch {
        // The dialog may have closed since discovery.
      }
    }
    if (alive && s.window)
      await s.cli.command(["call", "windows.close", "-p", "window=" + s.window]).catch(constVoid);
    if ((await NodeFSP.readlink(s.link).catch(() => null)) === s.copy) await NodeFSP.unlink(s.link);
    await NodeFSP.rm(NodePath.dirname(s.copy), { recursive: true, force: true });
    s.closed = true;
  }
  async close() {
    if (this.session) await this.release(this.session);
    this.session = undefined;
  }
  async expire() {
    if (this.session && performance.now() - this.session.last > 600000) await this.close();
  }
  async handle(owner: string, action: BrowserImportAction): Promise<BrowserImportView> {
    if (this.session && this.session.owner !== owner) return { state: "busy" };
    if (action.action === "cancel") {
      await this.close();
      return this.handle(owner, { action: "status" });
    }
    if (!this.session) {
      const source = await legacySource(this.directory, this.selected());
      if (!source) return hidden;
      if (action.action === "status")
        return { state: "available", profile: source.profile.name, profileId: source.profile.id };
      if (
        action.action !== "start" ||
        action.profileId !== source.profile.id ||
        action.profile !== source.profile.name
      )
        return failed;
      await this.start(owner, source);
    }
    const s = this.session;
    if (!s) return failed;
    const profile = s.source.profile.name;
    if (action.action === "click") s.last = performance.now();
    if (s.closed) {
      if (action.action === "verify" && this.selected().id === s.source.profile.id) {
        await NodeFSP.writeFile(s.source.marker, "verified\n", { flag: "wx", mode: 0o600 });
        this.session = undefined;
        return hidden;
      }
      return { state: "verify", profile };
    }
    if (this.host.managedPid !== s.pid) {
      await this.close();
      return failed;
    }
    if (!(await this.windows(s.cli, "ardia-import")).includes(s.dialog)) {
      await this.release(s);
      return { state: "verify", profile };
    }
    if (action.action === "click" && action.frame === s.frame && s.frame) {
      s.frame = "";
      const geometry = await this.x(s.cli, "getwindowgeometry", "--shell", s.dialog);
      const width = Number(/^WIDTH=(\d+)$/m.exec(geometry)?.[1]);
      const height = Number(/^HEIGHT=(\d+)$/m.exec(geometry)?.[1]);
      if (!(action.x < width && action.y < height)) return failed;
      await this.x(s.cli, "windowfocus", s.dialog);
      const location = await this.x(
        s.cli,
        "mousemove",
        "--window",
        s.dialog,
        String(action.x),
        String(action.y),
        "getmouselocation",
        "--shell",
      );
      if (!location.split("\n").includes("WINDOW=" + s.dialog)) return failed;
      await delay(60);
      if (!clickImportDialog(s.cli.env.DISPLAY!, Number(s.dialog), action.x, action.y))
        return failed;
      s.nonce = NodeCrypto.randomUUID();
      await delay(100);
      if (!(await this.windows(s.cli, "ardia-import")).includes(s.dialog)) {
        await this.release(s);
        return { state: "verify", profile };
      }
    }
    await this.x(s.cli, "windowraise", s.dialog);
    const { stdout } = await exec(
      "ffmpeg",
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "x11grab",
        "-draw_mouse",
        "0",
        "-window_id",
        s.dialog,
        "-i",
        s.cli.env.DISPLAY!,
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      { env: s.cli.env, timeout: 4000, encoding: "buffer", maxBuffer: 4000000 },
    );
    s.frame = NodeCrypto.createHash("sha256").update(s.nonce).update(stdout).digest("hex");
    return { state: "dialog", profile, frame: s.frame, image: stdout.toString("base64") };
  }
}
