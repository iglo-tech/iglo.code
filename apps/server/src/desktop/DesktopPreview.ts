import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type { ServerBrowserViewer, ServerBrowserViewerOutput } from "../preview/ServerBrowser.ts";
import { SessionControl } from "../preview/SessionControl.ts";
import type { Display, LinuxDesktop } from "./LinuxDesktop.ts";
import { DesktopError } from "./LinuxDesktop.ts";

const width = 1280;
const height = 800;
const keyNames = new Map(
  Object.entries({
    ArrowRight: "Right",
    ArrowLeft: "Left",
    ArrowUp: "Up",
    ArrowDown: "Down",
    Backspace: "BackSpace",
    Enter: "Return",
    Escape: "Escape",
    Tab: "Tab",
    Home: "Home",
    End: "End",
    Delete: "Delete",
    Insert: "Insert",
    PageDown: "Page_Down",
    PageUp: "Page_Up",
    " ": "space",
  }),
);
const decodeTree = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
function xWindowFocused(node: unknown): boolean {
  if (typeof node !== "object" || node === null) return false;
  if ("focused" in node && node.focused === true)
    return "shell" in node && node.shell === "xwayland";
  return (
    ("nodes" in node && Array.isArray(node.nodes) && node.nodes.some(xWindowFocused)) ||
    ("floating_nodes" in node &&
      Array.isArray(node.floating_nodes) &&
      node.floating_nodes.some(xWindowFocused))
  );
}

type Viewer = {
  id: string;
  output: Queue.Queue<ServerBrowserViewerOutput>;
  canOperate: boolean;
  paused: boolean;
  lastFrame?: Uint8Array | undefined;
  scale: number;
};
const Input = Schema.Struct({
  type: Schema.String,
  action: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  modifiers: Schema.optional(Schema.Int),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  deltaY: Schema.optional(Schema.Finite),
  deltaX: Schema.optional(Schema.Finite),
  button: Schema.optional(Schema.String),
});
const decode = Schema.decodeUnknownOption(Input);
type Message = typeof Input.Type;

export const make = Effect.fn("DesktopPreview.make")(function* (
  host: LinuxDesktop["Service"],
  display: Display,
  agent: string,
) {
  const scope = yield* Effect.scope;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const viewers = new Set<Viewer>();
  const wake = yield* Queue.sliding<void>(1);
  const control = new SessionControl(agent, () => broadcast());
  function broadcast() {
    for (const v of viewers)
      Queue.offerUnsafe(v.output, {
        _tag: "control",
        controller:
          control.controller === null
            ? "agent"
            : control.controller === v.id
              ? "you"
              : "another-viewer",
        generation: control.generation,
        canOperate: v.canOperate,
        dialog: null,
      });
  }

  // The stream already drops stale frames on slow sockets. Capture once for all
  // visible viewers and back off while the compositor is idle.
  let previous: Uint8Array | undefined;
  const capture = Effect.gen(function* () {
    const visible = [...viewers].filter((v) => !v.paused);
    if (!visible.length) {
      previous = undefined;
      return yield* Queue.take(wake);
    }
    const scale = Math.max(...visible.map((v) => v.scale));
    const data = yield* host.frame(display, scale);
    const unchanged = previous !== undefined && Buffer.compare(previous, data) === 0;
    if (!unchanged) previous = data;
    for (const v of visible) {
      if (v.paused || !viewers.has(v) || v.lastFrame === previous) continue;
      v.lastFrame = previous;
      Queue.offerUnsafe(v.output, { _tag: "frame", data, ack: Effect.void });
    }
    yield* Queue.take(wake).pipe(Effect.timeoutOption(unchanged ? "500 millis" : "150 millis"));
  });
  const failed = yield* Deferred.make<void>();
  yield* capture.pipe(
    Effect.forever,
    Effect.catch(() => Deferred.succeed(failed, undefined)),
    Effect.forkScoped,
  );
  const held = new Set<string>();
  const cursor = (args: string[]) =>
    host.input(display, { command: "swaymsg", args: ["-q", "seat", "seat0", "cursor", ...args] });
  const release = async () => {
    for (const button of held) await runPromise(cursor(["release", button]).pipe(Effect.ignore));
    held.clear();
  };
  const dispatch = Effect.fn("DesktopPreview.input")(function* (v: Viewer, m: Message) {
    if (m.type === "mouse" || m.type === "wheel" || m.type === "probe") {
      if (m.x === undefined || m.y === undefined) return;
      const x = Math.max(0, Math.min(width - 1, Math.round(m.x)));
      const y = Math.max(0, Math.min(height - 1, Math.round(m.y)));
      if (m.type === "probe") {
        // A compositor cannot inspect app fields. Allow the mobile keyboard on tap.
        Queue.offerUnsafe(v.output, { _tag: "probe", x: m.x, y: m.y, editable: true });
        return;
      }
      const commands = ["set", String(x), String(y)];
      if (m.type === "wheel") {
        const button = m.deltaY
          ? m.deltaY > 0
            ? "button5"
            : "button4"
          : (m.deltaX ?? 0) > 0
            ? "button7"
            : "button6";
        commands.push(
          ",",
          "seat",
          "seat0",
          "cursor",
          "press",
          button,
          ",",
          "seat",
          "seat0",
          "cursor",
          "release",
          button,
        );
      } else if (m.action === "down" || m.action === "up") {
        const button =
          m.button === "right" ? "button3" : m.button === "middle" ? "button2" : "button1";
        if (m.action === "down") held.add(button);
        else held.delete(button);
        commands.push(
          ",",
          "seat",
          "seat0",
          "cursor",
          m.action === "down" ? "press" : "release",
          button,
        );
      }
      return yield* cursor(commands);
    }
    if (m.type !== "text" && !(m.type === "key" && m.action === "down")) return;
    const key = m.key ?? "";
    const modifiers = m.modifiers ?? 0;
    const text =
      m.type === "text" ? m.text : !(modifiers & 7) && [...key].length === 1 ? key : undefined;
    const name =
      keyNames.get(key) ??
      (/^(?:[a-zA-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(key) ? key : undefined);
    if (!text && !name) return;
    const tree = yield* host.run(display, { command: "swaymsg", args: ["-r", "-t", "get_tree"] });
    const parsed = decodeTree(tree.stdout);
    if (tree.code !== 0 || parsed._tag === "None")
      return yield* new DesktopError({ reason: "command" });
    // wtype's custom keymap is not reliably honored by XWayland.
    const x11 = xWindowFocused(parsed.value);
    const command = x11 ? "xdotool" : "wtype";
    if (text)
      return yield* host.input(display, {
        command,
        args: x11 ? ["type", "--delay", "1", "--file", "-"] : ["-"],
        stdin: text,
      });
    if (!name) return;
    // Sway can drop a named key if the virtual keyboard appears or disappears in the same frame.
    const mods = ["alt", "ctrl", x11 ? "Super_L" : "logo", "shift"].filter(
      (_, i) => modifiers & (1 << i),
    );
    yield* host.input(display, {
      command,
      args: x11
        ? ["key", [...mods, name].join("+")]
        : ["-s", "20", ...mods.flatMap((m) => ["-M", m]), "-k", name, "-s", "20"],
    });
  });

  const attach = Effect.fn("DesktopPreview.attach")(function* (
    id: string,
    canOperate: boolean,
    paused: boolean,
    maxWidth: number,
    maxHeight: number,
  ) {
    const output = yield* Queue.sliding<ServerBrowserViewerOutput>(12);
    const scale = (w: number, h: number) => Math.min(1, w / width, h / height);
    const viewer: Viewer = {
      id,
      canOperate,
      paused,
      scale: scale(maxWidth, maxHeight),
      output,
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        viewers.delete(viewer);
        await control.disconnect(id, release);
      }),
    );
    viewers.add(viewer);
    Queue.offerUnsafe(output, { _tag: "viewport", width, height });
    broadcast();
    Queue.offerUnsafe(wake, undefined);
    return {
      output,
      setPaused: (next) =>
        Effect.sync(() => {
          viewer.paused = next;
          viewer.lastFrame = undefined;
          Queue.offerUnsafe(wake, undefined);
        }),
      setFrameCap: (w, h) =>
        Effect.sync(() => {
          viewer.scale = scale(w, h);
        }),
      input: (raw) =>
        Effect.promise(async () => {
          const decoded = decode(raw);
          if (!canOperate || decoded._tag === "None" || !viewers.has(viewer)) return;
          const m = decoded.value;
          const send = (input: Message) =>
            runPromise(
              dispatch(viewer, input).pipe(
                Effect.forkIn(scope),
                Effect.flatMap(Fiber.join),
                Effect.tap(() => Queue.offer(wake, undefined)),
              ),
            );
          if (m.type === "takeControl") await control.take(id);
          else if (m.type === "releaseControl") await control.release(id, release);
          else if (m.type === "mouse" && m.action === "move")
            await control.humanLatest(id, "move", m, send);
          else await control.human(id, () => send(m));
        }).pipe(Effect.catchCause(() => Effect.sync(broadcast))),
    } satisfies ServerBrowserViewer;
  });
  const close = Effect.promise(async () => {
    for (const v of viewers) Queue.offerUnsafe(v.output, { _tag: "gone" });
    await control.close();
  });
  return { attach, close, control, failed: Deferred.await(failed) };
});
