// oxlint-disable effecttsgo/node-builtin-import -- The standalone launcher and CLI share a local socket without the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export const permissions = ["all", "accessibility", "screen", "files"] as const;
const requests = [...permissions, "cleanup", "audit"] as const;
export type Permission = (typeof requests)[number];
export function permissionRequest(value: string | undefined) {
  return requests.find((p) => p === value);
}

function endpoint(baseDir: string, create: boolean) {
  const home = NodeFS.realpathSync(baseDir);
  const local = NodePath.join(home, "runtime", "permissions");
  // macOS sockaddr_un only has room for 103 bytes plus the terminator.
  const dir =
    Buffer.byteLength(local + "/request.sock") <= 103
      ? local
      : NodePath.join(
          "/tmp",
          "iglo-code-" + NodeCrypto.createHash("sha256").update(home).digest("hex").slice(0, 32),
        );
  if (create) NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = NodeFS.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Expected a private permissions directory.");
  return NodePath.join(dir, "request.sock");
}

// A terminal (including SSH) can become the responsible process for TCC. Only
// the signed-in user's service should start the native prompt process.
export function listenForPermissions(
  baseDir: string,
  run: (permission: Permission, signal: AbortSignal) => Promise<string>,
) {
  let busy = false;
  const controller = new AbortController();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const reply = (value: string) => {
      socket.end(value, () => socket.destroy());
    };
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let data = "";
    socket.on("data", (chunk) => {
      data += chunk.toString();
      if (data.length > 32) {
        socket.destroy();
        return;
      }
      if (!data.includes("\n")) return;
      socket.pause();
      const permission = requests.find((p) => p + "\n" === data);
      if (!permission || busy) {
        reply("error");
        return;
      }
      busy = true;
      socket.setTimeout(0);
      void run(permission, controller.signal)
        .then(reply, () => reply("error"))
        .finally(() => {
          busy = false;
        });
    });
  });
  server.on("error", (error) =>
    process.stderr.write(`[service-launcher] Permissions unavailable: ${error.message}\n`),
  );
  try {
    const path = endpoint(baseDir, true);
    if (NodeFS.lstatSync(path, { throwIfNoEntry: false })?.isSocket()) NodeFS.unlinkSync(path);
    server.listen(path);
  } catch (error) {
    process.stderr.write(`[service-launcher] Permissions unavailable: ${String(error)}\n`);
  }
  return () => {
    controller.abort();
    for (const socket of sockets) socket.destroy();
    server.close();
  };
}

export function requestPermissions(baseDir: string, permission: Permission) {
  return new Promise<string>((resolve, reject) => {
    const client = NodeNet.connect(endpoint(baseDir, false));
    client.on("connect", () => client.write(permission + "\n"));
    client.setTimeout(permission === "audit" ? 3000 : 125000, () =>
      client.destroy(new Error("Timed out waiting for macOS.")),
    );
    let result = "";
    client.on("data", (chunk) => {
      result += chunk.toString();
    });
    client.on("error", reject);
    client.on("close", () =>
      result.startsWith("iglo.code:")
        ? resolve(result)
        : reject(new Error("Permission request failed or already in progress.")),
    );
  });
}
