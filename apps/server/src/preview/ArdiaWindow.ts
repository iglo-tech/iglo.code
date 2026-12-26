// oxlint-disable effecttsgo/node-builtin-import -- Ardia windows belong to the native desktop.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import * as Function from "effect/Function";
import { delay, isArdiaGone, type ArdiaCli } from "./ArdiaCli.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const menu = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      submenu: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              ref: Schema.String,
              path: Schema.Array(Schema.Int),
            }),
          ),
        ),
      ),
    }),
  ),
);

async function minimizeLinux(cli: ArdiaCli, title: string) {
  if (cli.managed) {
    // Xvfb has no window manager to handle WM_CHANGE_STATE.
    await exec(
      "xdotool",
      [
        "search",
        "--sync",
        "--maxdepth",
        "1",
        "--onlyvisible",
        "--name",
        "^" + title + "$",
        "windowunmap",
      ],
      { env: cli.env, timeout: 1800 },
    );
    return;
  }
  const runtime = cli.env.XDG_RUNTIME_DIR ?? "/run/user/" + process.getuid?.();
  const env = {
    ...cli.env,
    XDG_RUNTIME_DIR: runtime,
    DBUS_SESSION_BUS_ADDRESS: cli.env.DBUS_SESSION_BUS_ADDRESS ?? "unix:path=" + runtime + "/bus",
  };
  const kwin = async (...args: string[]) =>
    (await exec("qdbus6", ["org.kde.KWin", ...args], { env, timeout: 2000 })).stdout.trim();
  const file = NodePath.join(cli.directory, title + ".js");
  await NodeFSP.writeFile(
    file,
    'const matches = workspace.windowList().filter(w => w.normalWindow && w.resourceClass.toLowerCase().includes("ardia") && w.caption === ' +
      JSON.stringify(title) +
      "); if(matches.length === 1) matches[0].minimized = true;",
    { mode: 0o600, flag: "wx" },
  );
  try {
    const id = await kwin("/Scripting", "org.kde.kwin.Scripting.loadScript", file, title);
    if (!/^\d+$/.test(id)) return;
    try {
      await kwin("/Scripting/Script" + id, "org.kde.kwin.Script.run");
      await delay(120);
    } finally {
      await kwin("/Scripting", "org.kde.kwin.Scripting.unloadScript", title);
    }
  } finally {
    await NodeFSP.unlink(file);
  }
}

// Never activate a window to minimize it. Ardia guards the menu action by window ID.
// On Linux its native window IDs aren't exposed. Give just our blank tab a unique title.
async function minimize(cli: ArdiaCli, window: string, blank: string) {
  if (cli.platform === "darwin") {
    const rows = menu(await cli.command(["call", "menus.bar"]));
    const item = rows
      .flatMap((row) => row.submenu ?? [])
      .find((row) => row.ref.startsWith("sel:performMiniaturize:@"));
    if (item)
      await cli.command(["call", "menus.runBar", "--params", JSON.stringify({ ...item, window })]);
    return;
  }
  if (cli.platform !== "linux") return;
  const title = "iglo-" + NodeCrypto.randomUUID();
  await cli.command(["tabs", "rename", blank, title]);
  try {
    await minimizeLinux(cli, title);
  } finally {
    await cli.command(["tabs", "rename", blank]);
  }
}

const owned = Schema.Struct({
  id: Schema.String,
  profile: Schema.String,
  blank: Schema.NullOr(Schema.String),
  tabs: Schema.Array(Schema.Struct({ id: Schema.String, session: Schema.String })),
  popups: Schema.optional(
    Schema.Array(Schema.Struct({ session: Schema.String, targetId: Schema.String })),
  ),
});
type Owned = typeof owned.Type;

const mapped = Schema.decodeUnknownSync(Schema.Struct({ targetId: Schema.String }));
const targets = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({
      targetInfos: Schema.Array(
        Schema.Struct({
          targetId: Schema.String,
          type: Schema.String,
          openerId: Schema.optional(Schema.String),
        }),
      ),
    }),
  }),
);
const decode = Schema.decodeUnknownSync(Schema.Array(owned));
const windows = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      profile: Schema.String,
      tabs: Schema.Array(
        Schema.Struct({ id: Schema.String, url: Schema.String, profile: Schema.String }),
      ),
    }),
  ),
);
const created = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, profile: Schema.String, activeTab: Schema.String }),
);
const opened = Schema.decodeUnknownSync(
  Schema.Struct({ tab: Schema.String, window: Schema.String }),
);

const STATE_FILE = "agent-windows.json";

export class ArdiaWindows {
  /** Whether an earlier server recorded tabs or popups that may still be open. */
  static async recorded(directory: string) {
    const raw = await NodeFSP.readFile(NodePath.join(directory, STATE_FILE), "utf8").catch(
      () => "[]",
    );
    return decode(JSON.parse(raw)).some((state) => state.tabs.length > 0 || state.popups?.length);
  }
  private readonly cli: ArdiaCli;
  private readonly file: string;
  private readonly byProfile = new Map<string, Owned>();
  private ready = false;
  private retired = false;
  private readonly pending = new Set<string>();
  /** Sessions of an earlier server's tabs and popups, by profile, until collect queues them. */
  private readonly leftovers = new Map<string, Set<string>>();
  retire() {
    this.retired = true;
    return this.queue;
  }
  private queue = Promise.resolve();
  constructor(cli: ArdiaCli) {
    this.cli = cli;
    this.file = NodePath.join(cli.directory, STATE_FILE);
  }
  private serialize<T>(f: () => Promise<T>) {
    const result = this.queue.then(() => {
      if (this.retired) throw new Error("Ardia restarted.");
      return f();
    });
    this.queue = result.then(Function.constVoid, Function.constVoid);
    return result;
  }
  private async save(state: Owned) {
    this.byProfile.set(state.profile, state);
    const tmp = this.file + "." + NodeCrypto.randomUUID();
    await NodeFSP.writeFile(tmp, JSON.stringify([...this.byProfile.values()]), {
      mode: 0o600,
      flag: "wx",
    });
    await NodeFSP.rename(tmp, this.file);
  }
  private async add(window: string) {
    const result = opened(
      await this.cli.command([
        "call",
        "new_tab",
        "--params",
        JSON.stringify({ window, url: "about:blank", background: true }),
      ]),
    );
    if (result.window !== window) throw new Error("Ardia opened a tab in a different window.");
    return result.tab;
  }
  private async remove(state: Owned, id: string) {
    const tab = state.tabs.find((tab) => tab.id === id);
    if (!tab) return;
    const live = await this.live(state);
    if (live?.tabs.some((tab) => tab.id === id && tab.profile === state.profile)) {
      if (live.tabs.length === 1) {
        state = { ...state, blank: await this.add(state.id) };
        await this.save(state);
      }
      await this.cli.command(["tabs", "close", id]);
    }
    await this.save({ ...state, tabs: state.tabs.filter((tab) => tab.id !== id) });
  }
  private async live(state: Owned) {
    return windows(await this.cli.command(["call", "windows"])).find(
      (w) => w.id === state.id && w.profile === state.profile,
    );
  }
  /** Attaches to a page for one call. Returns undefined when that page no longer exists. */
  private async onTarget(targetId: string, method: string, params: Record<string, string> = {}) {
    const session = "iglo-" + NodeCrypto.randomUUID();
    try {
      await this.cli.browse(session, ["tab", targetId], undefined, 5000);
      const args = ["cdp", method, "--params", "-"];
      return await this.cli.browse(session, args, JSON.stringify(params), 5000);
    } catch (error) {
      if (isArdiaGone(error)) return undefined;
      throw error;
    } finally {
      await this.cli.browse(session, ["close"], undefined, 5000).catch(Function.constVoid);
    }
  }
  /**
   * Queues what an earlier server left open. Ardia's app lists leave popups out, so this follows
   * DevTools targets, which are never reused. Closing an opener erases its popups' openerId, so
   * a tab whose popups cannot be read yet stays open until a later attempt.
   */
  private async collect(profile: string, sessions: Set<string>) {
    const state = this.byProfile.get(profile);
    if (!state) return;
    const live = await this.live(state);
    const popups = (state.popups ?? []).filter((popup) => sessions.has(popup.session));
    const known = new Set(popups.map((popup) => popup.targetId));
    const found: typeof popups = [];
    const ready: string[] = [];
    let waiting = false;
    for (const { id, session } of state.tabs) {
      if (!sessions.has(session)) continue;
      if (live?.tabs.some((tab) => tab.id === id && tab.profile === profile)) {
        const reply = await this.cli
          .command(["call", "devtools.attach", "-p", "tab=" + id], 5000)
          .catch(() => undefined);
        if (reply === undefined) {
          waiting = true;
          continue;
        }
        known.add(mapped(reply).targetId);
      }
      ready.push(session);
    }
    for (const root of known) {
      const reply = await this.onTarget(root, "Target.getTargets");
      if (reply === undefined) continue;
      const pages = targets(reply).result.targetInfos.filter((target) => target.type === "page");
      // A Set also visits what is added while it is iterated, so popups of popups are found.
      for (const opener of known)
        for (const { targetId, openerId } of pages)
          if (openerId === opener && !known.has(targetId)) {
            known.add(targetId);
            found.push({ session: "iglo-" + NodeCrypto.randomUUID(), targetId });
          }
      break;
    }
    await this.save({ ...state, popups: [...(state.popups ?? []), ...found] });
    for (const { session } of [...popups, ...found]) {
      this.pending.add(session);
      sessions.delete(session);
    }
    for (const session of ready) {
      await this.cli.browse(session, ["close"]).catch(Function.constVoid);
      this.pending.add(session);
      sessions.delete(session);
    }
    if (!waiting) this.leftovers.delete(profile);
  }
  private async restore() {
    if (this.ready) return;
    const raw = await NodeFSP.readFile(this.file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    // No browser sessions survive a server restart. Reap only recorded tab IDs
    // still inside the original window and profile, never a restored human tab.
    for (const state of decode(JSON.parse(raw))) {
      this.byProfile.set(state.profile, state);
      this.leftovers.set(
        state.profile,
        new Set([...state.tabs, ...(state.popups ?? [])].map((page) => page.session)),
      );
    }
    this.ready = true;
  }
  reserve(profile: string, session: string) {
    return this.serialize(async () => {
      await this.restore();
      await this.flush();
      let state = this.byProfile.get(profile);
      const live = state ? await this.live(state) : undefined;
      if (!state || !live) {
        const w = created(
          await this.cli.command([
            "call",
            "windows.create",
            "--params",
            JSON.stringify({ profile, url: "about:blank" }),
          ]),
        );
        if (w.profile !== profile) throw new Error("Ardia opened another profile.");
        // Popups have windows of their own and can outlive the one that opened them.
        state = { profile, id: w.id, tabs: [], blank: w.activeTab, popups: state?.popups ?? [] };
        await this.save(state);
        await minimize(this.cli, w.id, w.activeTab).catch(Function.constVoid);
      }
      const tabId = await this.add(state.id);
      const next = { ...state, tabs: [...state.tabs, { id: tabId, session }] };
      await this.save(next);
      // A person can move a tab or switch profiles while the CLI is working.
      const current = await this.live(next);
      if (
        !current?.tabs.some(
          (t) => t.id === tabId && t.profile === profile && t.url === "about:blank",
        )
      )
        throw new Error("Ardia changed tabs or profiles during setup.");
      if (state.blank) {
        if (
          current.tabs.some(
            (t) => t.profile === profile && t.id === next.blank && t.url === "about:blank",
          )
        )
          await this.cli.command(["tabs", "close", state.blank]);
        await this.save({ ...next, blank: null });
      }
      return { windowId: state.id, tabId };
    });
  }
  recordPopup(profile: string, popup: { readonly session: string; readonly targetId: string }) {
    return this.serialize(async () => {
      const state = this.byProfile.get(profile);
      if (state) await this.save({ ...state, popups: [...(state.popups ?? []), popup] });
    });
  }
  private async finish(session: string) {
    for (const state of this.byProfile.values()) {
      const tab = state.tabs.find((tab) => tab.session === session);
      if (tab) await this.remove(state, tab.id);
      const popup = state.popups?.find((popup) => popup.session === session);
      if (popup) {
        const { targetId } = popup;
        await this.onTarget(targetId, "Target.closeTarget", { targetId });
        await this.save({ ...state, popups: state.popups?.filter((other) => other !== popup) });
      }
    }
    this.pending.delete(session);
  }
  private async minimizeBlank(profile: string) {
    const state = this.byProfile.get(profile);
    if (
      state?.blank &&
      (await this.live(state))?.tabs.some(
        (t) => t.profile === profile && t.id === state.blank && t.url === "about:blank",
      )
    )
      await minimize(this.cli, state.id, state.blank);
  }
  private async flush() {
    const leftovers = [...this.leftovers];
    for (const [profile, sessions] of leftovers)
      await this.collect(profile, sessions).catch(Function.constVoid);
    for (const session of this.pending) await this.finish(session).catch(Function.constVoid);
    for (const [profile] of leftovers)
      if (!this.leftovers.has(profile)) await this.minimizeBlank(profile).catch(Function.constVoid);
  }
  retry() {
    // The idle sweep calls this, so leftovers close even when nobody opens a new tab.
    return this.serialize(async () => {
      await this.restore();
      await this.flush();
    });
  }
  release(session: string) {
    return this.serialize(async () => {
      this.pending.add(session);
      await this.finish(session);
    });
  }
}
