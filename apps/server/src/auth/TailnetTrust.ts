import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readTailscaleOwner, readTailscaleWhois } from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { ChildProcessSpawner } from "effect/process";

import { ServerSettingsService } from "../serverSettings.ts";
import { readRequestSocket } from "./utils.ts";

/** A device the tailnet says belongs to the same Tailscale user as this machine. */
export interface TailnetDevice {
  readonly machineName: string | null;
}

export class TailnetTrust extends Context.Service<
  TailnetTrust,
  {
    /** The caller's device when it is one of this machine's owner's own; none otherwise. */
    readonly identify: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<Option.Option<TailnetDevice>>;
  }
>()("t3/auth/TailnetTrust") {}

const isLoopback = (address: string) => address.startsWith("127.") || address === "::1";

const isTailnetAddress = (address: string) =>
  isSharedAddressSpaceHost(address) || isTailnetHost(address);

const portHex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

/**
 * Owners of the sockets in `/proc/net/tcp{,6}` tables connected from local `clientPort` to
 * `serverPort`: the proxy end of a connection this server accepted on loopback.
 */
export function procNetClientUids(
  tables: ReadonlyArray<string>,
  clientPort: number,
  serverPort: number,
): ReadonlyArray<number> {
  const local = `:${portHex(clientPort)}`;
  const remote = `:${portHex(serverPort)}`;
  const uids: Array<number> = [];
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      // sl local rem st tx:rx tr:when retrnsmt uid
      if (fields.length < 8) continue;
      if (!fields[1]!.endsWith(local) || !fields[2]!.endsWith(remote) || fields[3] !== "01") {
        continue;
      }
      const uid = Number.parseInt(fields[7]!, 10);
      if (Number.isInteger(uid)) uids.push(uid);
    }
  }
  return uids;
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const ownUid = yield* HostProcess.UserId;

  /**
   * Tailscale Serve proxies from loopback and names the caller in X-Forwarded-For, which any local
   * process could also send. Only a proxy running as root (tailscaled) or as this server's own OS
   * user is believed. Linux shows socket owners; elsewhere the header is never believed, so a
   * device there joins over the machine's tailnet address instead.
   */
  const servedByTrustedProxy = Effect.fn("TailnetTrust.servedByTrustedProxy")(function* (
    clientPort: number,
    serverPort: number,
  ) {
    if (platform !== "linux") return false;
    const tables = yield* Effect.forEach(["/proc/net/tcp", "/proc/net/tcp6"], (path) =>
      fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
    );
    const uids = procNetClientUids(tables, clientPort, serverPort);
    return uids.length > 0 && uids.every((uid) => uid === 0 || uid === ownUid);
  });

  const callerAddress = Effect.fn("TailnetTrust.callerAddress")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const socket = readRequestSocket(request);
    if (!socket) return undefined;
    if (isTailnetAddress(socket.remoteAddress)) return socket.remoteAddress;
    if (!isLoopback(socket.remoteAddress)) return undefined;
    // Serve appends the caller as the last entry; earlier ones are whatever the caller sent.
    const forwarded = request.headers["x-forwarded-for"]?.split(",").at(-1)?.trim();
    if (!forwarded || !isTailnetAddress(forwarded)) return undefined;
    if (socket.remotePort === undefined || socket.localPort === undefined) return undefined;
    return (yield* servedByTrustedProxy(socket.remotePort, socket.localPort))
      ? forwarded
      : undefined;
  });

  const identify: TailnetTrust["Service"]["identify"] = Effect.fn("TailnetTrust.identify")(
    function* (request) {
      const enabled = yield* settings.getSettings.pipe(
        Effect.map((current) => current.trustTailnetDevices),
        Effect.orElseSucceed(() => false),
      );
      if (!enabled) return Option.none();
      const address = yield* callerAddress(request);
      if (address === undefined) return Option.none();
      const [owner, peer] = yield* Effect.all([readTailscaleOwner, readTailscaleWhois(address)], {
        concurrency: "unbounded",
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      if (owner === null || peer.userId !== owner) return Option.none();
      return Option.some({ machineName: peer.machineName });
    },
    (effect) =>
      effect.pipe(
        Effect.tapError((error) =>
          Effect.logDebug("could not check a tailnet caller", { reason: error._tag }),
        ),
        Effect.orElseSucceed(() => Option.none<TailnetDevice>()),
      ),
  );

  return TailnetTrust.of({ identify });
});

export const layer = Layer.effect(TailnetTrust, make);

/** For tests of other routes: no caller is a tailnet device. */
export const layerTrustsNobody = Layer.succeed(
  TailnetTrust,
  TailnetTrust.of({
    identify: Effect.fn("TailnetTrust.identify")(function* () {
      return Option.none<TailnetDevice>();
    }),
  }),
);
