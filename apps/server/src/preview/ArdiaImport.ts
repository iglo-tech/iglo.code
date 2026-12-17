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

// Only the known 640×600 Chromium form. Fingerprint the dark text of the six
// English labels independently of hover and the background gradient. Different
// fonts, layouts or translations keep native defaults for manual selection.
function importCheckboxes(rgb: Buffer) {
  if (rgb.length !== 640 * 600 * 3) return [];
  const mask = Buffer.alloc(640 * 600);
  for (let y = 220; y < 310; y++) {
    for (let x = 28; x < 550; x++) {
      const i = y * 640 + x;
      mask[i] = Number(rgb[3 * i]! < 80 && rgb[3 * i + 1]! < 90 && rgb[3 * i + 2]! < 100);
    }
  }
  if (
    NodeCrypto.createHash("sha256").update(mask).digest("hex") !==
    "7ca086990152f45267e6ef760d64590032dd676bfacd6b1dc3d212da9746a905"
  )
    return [];
  // History, passwords, cookies, addresses and cards, tabs, extensions.
  const boxes = [
    [39, 261],
    [124, 261],
    [230, 261],
    [319, 261],
    [492, 261],
    [39, 298],
  ] as const;
  const checked = ([x, y]: readonly [number, number]) => {
    const i = (640 * y + x + 3) * 3;
    return rgb[i] === 0 && rgb[i + 1] === 122 && rgb[i + 2] === 255;
  };
  if (!checked(boxes[1]) || !checked(boxes[2])) return [];
  return [boxes[0], boxes[3], boxes[4], boxes[5]].filter(checked);
}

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
      await delay(150);
      // Defaults are optional. If discovery fails, leave the native choices to the owner.
      await this.selectDefaults(session).catch(constVoid);
      session.last = performance.now();
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  private async selectDefaults(s: ImportSession) {
    for (let remaining = 4; remaining > 0; remaining--) {
      if (!(await this.windows(s.cli, "ardia-import")).includes(s.dialog)) return;
      const boxes = importCheckboxes(await this.capture(s, true));
      if (boxes.length !== remaining || !boxes[0]) return;
      const [x, y] = boxes[0];
      if (!(await this.click(s, x, y))) return;
      await delay(100);
    }
  }
  private async click(s: ImportSession, x: number, y: number) {
    const geometry = await this.x(s.cli, "getwindowgeometry", "--shell", s.dialog);
    const width = Number(/^WIDTH=(\d+)$/m.exec(geometry)?.[1]);
    const height = Number(/^HEIGHT=(\d+)$/m.exec(geometry)?.[1]);
    if (!(x < width && y < height)) return false;
    await this.x(s.cli, "windowfocus", s.dialog);
    const location = await this.x(
      s.cli,
      "mousemove",
      "--window",
      s.dialog,
      String(x),
      String(y),
      "getmouselocation",
      "--shell",
    );
    if (!location.split("\n").includes("WINDOW=" + s.dialog)) return false;
    await delay(60);
    return clickImportDialog(s.cli.env.DISPLAY!, Number(s.dialog), x, y);
  }
  private async capture(s: ImportSession, raw = false) {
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
        ...(raw ? ["-pix_fmt", "rgb24", "-f", "rawvideo"] : ["-c:v", "png", "-f", "image2pipe"]),
        "pipe:1",
      ],
      { env: s.cli.env, timeout: 4000, encoding: "buffer", maxBuffer: 4000000 },
    );
    return stdout;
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
      try {
        await this.start(owner, source);
      } catch (error) {
        if (error instanceof Error && error.message === "Profile busy")
          return { ...failed, reason: "occupied" };
        throw error;
      }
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
      try {
        if (!(await this.click(s, action.x, action.y))) return { ...failed, reason: "pointer" };
      } catch {
        return { ...failed, reason: "input" };
      }
      s.nonce = NodeCrypto.randomUUID();
      await delay(100);
      if (!(await this.windows(s.cli, "ardia-import")).includes(s.dialog)) {
        await this.release(s);
        return { state: "verify", profile };
      }
    }
    const stdout = await this.capture(s).catch(() => undefined);
    if (!stdout) return { ...failed, reason: "frame" };
    s.frame = NodeCrypto.createHash("sha256").update(s.nonce).update(stdout).digest("hex");
    return { state: "dialog", profile, frame: s.frame, image: stdout.toString("base64") };
  }
}
