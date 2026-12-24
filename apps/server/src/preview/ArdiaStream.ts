// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Ardia's loopback WebSocket and ffmpeg run outside the Effect runtime.
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import type { ArdiaPage } from "./ServerBrowserPage.ts";

const frame = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("frame"), data: Schema.String })),
);
const encoder = (id: string, path: string, fps: number, latest: () => Buffer | undefined) => {
  const child = NodeChildProcess.spawn(
    "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-framerate",
      String(fps),
      "-i",
      "pipe:0",
      "-an",
      "-c:v",
      "libvpx-vp9",
      "-deadline",
      "realtime",
      "-cpu-used",
      "7",
      "-threads",
      "2",
      "-pix_fmt",
      "yuv420p",
      "-fs",
      String(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
      path,
    ],
    { stdio: ["pipe", "ignore", "ignore"] },
  );
  const result = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", Function.constVoid);
  const write = () => {
    const data = latest();
    if (data && child.stdin.writable && !child.stdin.writableNeedDrain) child.stdin.write(data);
  };
  write();
  const timer = setInterval(write, 1000 / fps);
  return {
    id,
    path,
    finish: async () => {
      clearInterval(timer);
      write();
      child.stdin.end();
      const timeout = setTimeout(() => child.kill("SIGKILL"), 60000);
      try {
        return await result;
      } finally {
        clearTimeout(timeout);
      }
    },
  };
};
export class ArdiaStream {
  private readonly page: ArdiaPage;
  private readonly emit: (data: Buffer) => void;
  private socket: WebSocket | undefined;
  private starting: Promise<void> | undefined;
  private latest: Buffer | undefined;
  private recording: ReturnType<typeof encoder> | undefined;
  private watching = false;
  private readonly disconnected: () => void;
  constructor(page: ArdiaPage, emit: (data: Buffer) => void, disconnected: () => void) {
    this.disconnected = disconnected;
    this.page = page;
    this.emit = emit;
  }
  private async start() {
    const address = await this.page.cli.enableStream(this.page.target.session);
    const socket = new WebSocket(address);
    this.socket = socket;
    socket.onmessage = (event) => {
      const decoded = frame(event.data);
      if (decoded._tag !== "Some") return;
      this.latest = Buffer.from(decoded.value.data, "base64");
      this.emit(this.latest);
    };
    socket.onclose = () => {
      if (this.socket === socket) {
        this.starting = undefined;
        this.socket = undefined;
        this.latest = undefined;
        this.disconnected();
      }
    };
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        socket.close();
        reject(new Error("Ardia stream timed out."));
      }, 8000);
      socket.onopen = () => {
        clearTimeout(timeout);
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timeout);
        reject(new Error("Ardia stream failed."));
      };
    });
  }
  private connect() {
    return (this.starting ??= this.start().catch((error: unknown) => {
      this.starting = undefined;
      throw error;
    }));
  }
  send(value: Record<string, unknown>) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error("Reconnect the Ardia stream.");
    this.socket.send(JSON.stringify(value));
  }
  async watch(active: boolean) {
    this.watching = active;
    if (active) {
      await this.connect();
      if (this.latest) this.emit(this.latest);
    } else if (!this.recording) await this.disconnect();
  }
  private async disconnect() {
    await this.starting?.catch(Function.constVoid);
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
    this.starting = undefined;
    this.latest = undefined;
    await this.page.browse("stream", "disable").catch(Function.constVoid);
  }
  async record(id: string, path: string, fps: number) {
    if (this.recording) throw new Error("Recording is already active.");
    await this.connect();
    this.recording = encoder(id, path, fps, () => this.latest);
  }
  async stop() {
    const current = this.recording;
    if (!current) throw new Error("No recording is active.");
    this.recording = undefined;
    try {
      if (!(await current.finish()))
        throw new Error("Ardia recording failed. Check that ffmpeg is installed.");
      const { size } = await NodeFSP.stat(current.path);
      if (!size || size > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
        throw new Error("Recording is empty or too large.");
      return {
        path: current.path,
        id: current.id,
        uploadedAttachmentId: current.id,
        mimeType: "video/webm",
        sizeBytes: size,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      await NodeFSP.rm(current.path, { force: true });
      throw error;
    } finally {
      if (!this.watching) await this.disconnect();
    }
  }
  async close() {
    if (this.recording) {
      const current = this.recording;
      await current.finish();
      await NodeFSP.rm(current.path, { force: true }).catch(Function.constVoid);
    }
    if (this.starting) await this.disconnect();
  }
}
