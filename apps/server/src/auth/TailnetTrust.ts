import * as NodeNet from "node:net";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readTailscaleOwner,
  readTailscaleServeRoutesTo,
  readTailscaleWhois,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowsRemoteClients } from "../policy/managedLimits.ts";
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

/** A literal tailnet IP; names never count, since only whois says who an address is. */
export function tailnetIpAddress(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const address = trimmed.toLowerCase().startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  const family = NodeNet.isIP(address);
  if (family === 4) return isSharedAddressSpaceHost(address) ? address : undefined;
  if (family === 6) return isTailnetHost(address) ? address : undefined;
  return undefined;
}

const portHex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");

// /proc/net stores addresses as little-endian 32-bit words: 127.x.y.z ends in 7F.
const isLoopbackHex = (hex: string) =>
  (hex.length === 8 && hex.endsWith("7F")) ||
  hex === "00000000000000000000000001000000" ||
  (hex.length === 32 && hex.startsWith("0000000000000000FFFF0000") && hex.endsWith("7F"));

/**
 * Owners of every loopback socket in `/proc/net/tcp{,6}` tables connected from local
 * `clientPort` to `serverPort`, whatever its state: the proxy end of a connection this server
 * accepted on loopback, plus any socket that could be mistaken for it.
 */
export function procNetClientUids(
  tables: ReadonlyArray<string>,
  clientPort: number,
  serverPort: number,
): ReadonlyArray<number> {
  const local = portHex(clientPort);
  const remote = portHex(serverPort);
  const uids: Array<number> = [];
  for (const table of tables) {
    for (const line of table.split("\n").slice(1)) {
      // sl local rem st tx:rx tr:when retrnsmt uid
      const fields = line.trim().split(/\s+/);
      if (fields.length < 8) continue;
      const [localAddress, localPort] = fields[1]!.split(":");
      const [remoteAddress, remotePort] = fields[2]!.split(":");
      if (localPort !== local || remotePort !== remote) continue;
      if (!isLoopbackHex(localAddress!) || !isLoopbackHex(remoteAddress!)) continue;
      const uid = Number.parseInt(fields[7]!, 10);
      uids.push(Number.isInteger(uid) ? uid : -1);
    }
  }
  return uids;
}

// Each check runs `tailscale` twice; callers on the tailnet must not fork without bound.
const CONCURRENT_CHECKS = 2;

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const checks = yield* Semaphore.make(CONCURRENT_CHECKS);

  /**
   * Serve names the caller in X-Forwarded-For, which a local forwarder would pass through from a
   * remote caller, so it counts only on a root-owned loopback connection (tailscaled) carrying
   * Serve's identity header to a port Serve routes here. See 04_environment-auth.md.
   */
  const servedByTailscale = Effect.fn("TailnetTrust.servedByTailscale")(function* (
    request: HttpServerRequest.HttpServerRequest,
    clientPort: number,
    server: { readonly address: string; readonly port: number },
  ) {
    if (platform !== "linux" || request.headers["tailscale-user-login"] === undefined) {
      return false;
    }
    const tables = yield* Effect.forEach(["/proc/net/tcp", "/proc/net/tcp6"], (path) =>
      fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => "")),
    );
    const uids = procNetClientUids(tables, clientPort, server.port);
    if (uids.length === 0 || uids.some((uid) => uid !== 0)) return false;
    // The loopback address Serve dialed, not the bind host: 0.0.0.0 is not what a route names.
    const routes = yield* readTailscaleServeRoutesTo({
      host: server.address,
      port: server.port,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return routes.some((route) => route.mount !== undefined);
  });

  const callerAddress = Effect.fn("TailnetTrust.callerAddress")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const socket = readRequestSocket(request);
    if (!socket) return undefined;
    const direct = tailnetIpAddress(socket.remoteAddress);
    if (direct !== undefined) return direct;
    if (!isLoopback(socket.remoteAddress)) return undefined;
    // Serve appends the caller as the last entry; earlier ones are whatever the caller sent.
    const forwarded = tailnetIpAddress(request.headers["x-forwarded-for"]?.split(",").at(-1));
    if (forwarded === undefined) return undefined;
    if (socket.remotePort === undefined || socket.localPort === undefined) return undefined;
    return (yield* servedByTailscale(request, socket.remotePort, {
      address: socket.localAddress ?? "127.0.0.1",
      port: socket.localPort,
    }))
      ? forwarded
      : undefined;
  });

  const identify: TailnetTrust["Service"]["identify"] = Effect.fn("TailnetTrust.identify")(
    function* (request) {
      if (!allowsRemoteClients(policy)) return Option.none();
      const enabled = yield* settings.getSettings.pipe(
        Effect.map((current) => current.trustTailnetDevices),
        Effect.orElseSucceed(() => false),
      );
      if (!enabled) return Option.none();
      return yield* checks.withPermits(1)(
        Effect.gen(function* () {
          const address = yield* callerAddress(request);
          if (address === undefined) return Option.none<TailnetDevice>();
          const [owner, peer] = yield* Effect.all(
            [readTailscaleOwner, readTailscaleWhois(address)],
            { concurrency: 2 },
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
          return owner !== null && peer.userId === owner
            ? Option.some({ machineName: peer.machineName })
            : Option.none<TailnetDevice>();
        }),
      );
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
      return yield* Effect.succeedNone;
    }),
  }),
);
