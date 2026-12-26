// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 names the ownership marker without including server paths in socket names.
import * as NodeCrypto from "node:crypto";

import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { isProcessAlive } from "../serverRuntimeState.ts";

const desktopName = /^ig-([1-9]\d{0,6})-(\d+)-[a-zA-Z0-9]{6}$/;

export const make = Effect.fn("DesktopHomes.make")(function* (runtime: string, stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = process.getuid?.();
  const processes = PosixProcessTree.makePosixProcessTreeController("linux");
  const owner = processes.identity(process.pid);
  if (!owner || uid === undefined || !path.isAbsolute(runtime)) return;
  const root = path.resolve(runtime);
  const privateDirectory = (info: FileSystem.File.Info) =>
    info.type === "Directory" && Option.contains(info.uid, uid) && (info.mode & 0o777) === 0o700;
  const original = yield* fs.lstat(root);
  if (
    !privateDirectory(original) ||
    Option.isNone(original.ino) ||
    (yield* fs.realPath(root)) !== root
  )
    return;
  const sameRoot = Effect.gen(function* () {
    const info = yield* fs.lstat(root);
    return (
      privateDirectory(info) &&
      info.dev === original.dev &&
      Option.getOrUndefined(info.ino) === Option.getOrUndefined(original.ino) &&
      (yield* fs.realPath(root)) === root
    );
  });
  const namespace = yield* fs.readLink("/proc/self/ns/pid");

  // A copied marker cannot claim another directory. Neither the marker nor the
  // directory contents supply a path for deletion.
  const marker = Effect.fn("DesktopHomes.marker")(function* (home: string) {
    const info = yield* fs.lstat(home);
    if (!privateDirectory(info) || Option.isNone(info.ino)) return;
    const digest = NodeCrypto.createHash("sha256")
      .update([stateDir, namespace, home, info.dev, info.ino.value].join("\0"))
      .digest("hex");
    return path.join(home, ".iglo-owner-" + digest);
  });
  const remove = Effect.fn("DesktopHomes.remove")(
    function* (home: string, previous?: { pid: number; startTime: string }) {
      if (!(yield* sameRoot)) return;
      const file = yield* marker(home);
      if (!file) return;
      const proof = yield* fs.lstat(file);
      if (
        proof.type !== "File" ||
        proof.size !== 0n ||
        !Option.contains(proof.uid, uid) ||
        !Option.contains(proof.nlink, 1n)
      )
        return;
      if (previous) {
        const current = processes.identity(previous.pid);
        if (current ? current.startTime === previous.startTime : isProcessAlive(previous.pid))
          return;
      }
      yield* fs.remove(home, { recursive: true });
    },
    (effect) => Effect.ignore(effect),
  );

  for (const name of yield* fs.readDirectory(root)) {
    const match = desktopName.exec(name);
    if (!match) continue;
    yield* remove(path.join(root, name), { pid: Number(match[1]), startTime: match[2]! });
  }

  const prefix = `ig-${owner.pid}-${owner.startTime}-`;
  // Linux sockaddr_un includes a trailing NUL. Sway adds its own PID to the name.
  if (Buffer.byteLength(path.join(root, prefix + "XXXXXX", `sway-ipc.${uid}.4194304.sock`)) >= 108)
    return;
  return Effect.acquireRelease(
    Effect.gen(function* () {
      if (!(yield* sameRoot)) return;
      const home = yield* fs.makeTempDirectory({ directory: root, prefix });
      const file = yield* marker(home);
      if (!file) return;
      yield* fs
        .writeFileString(file, "", { flag: "wx", mode: 0o600 })
        .pipe(Effect.onError(() => fs.remove(home).pipe(Effect.ignore)));
      return home;
    }),
    (home) => (home ? remove(home) : Effect.void),
  );
});
