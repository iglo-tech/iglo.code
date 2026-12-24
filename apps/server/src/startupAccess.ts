import { formatHostForUrl, isWildcardHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { QrCode } from "@t3tools/shared/qrCode";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerConfig from "./config.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import { hostShellWord } from "./cli/invocation.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import { resolveBaseDir } from "./os-jank.ts";

export interface HeadlessServeAccessInfo {
  readonly connectionString: string;
  readonly token: string;
  readonly pairingUrl: string;
}

export const isLoopbackHost = (host: string | undefined): boolean => {
  if (!host || host.length === 0) {
    return true;
  }

  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "[::1]" ||
    host.startsWith("127.")
  );
};

export const loopbackUrlHostForAddress = (address: NetAddress.InetAddress): string =>
  NetAddress.isUnspecified(address.address)
    ? "127.0.0.1"
    : NetAddress.formatUrlHostString(NetAddress.formatIp(address.address));

const normalizeHost = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

// A startup URL names the address the server bound; `localhost` can resolve to the other
// address family, where this server is not listening.
const loopbackAddressFor = (host: string | undefined): string =>
  host !== undefined && normalizeHost(host) === "::" ? "::1" : "127.0.0.1";

/** The origin a browser on this machine uses to reach a server bound to `host`. */
export const resolveLocalOrigin = (host: string | undefined, port: number): string =>
  `http://${formatHostForUrl(host && !isWildcardHost(host) ? normalizeHost(host) : loopbackAddressFor(host))}:${port}`;

const resolveListeningPort = (address: unknown, fallbackPort: number): number => {
  if (
    typeof address === "object" &&
    address !== null &&
    "port" in address &&
    typeof address.port === "number"
  ) {
    return address.port;
  }
  return fallbackPort;
};

export const buildPairingUrl = (connectionString: string, token: string): string => {
  const url = new URL(connectionString);
  url.pathname = "/pair";
  url.searchParams.delete("token");
  url.hash = new URLSearchParams([["token", token]]).toString();
  return url.toString();
};

export const renderTerminalQrCode = (value: string, margin = 2): string => {
  const qrCode = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
  const rows: Array<string> = [];
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && x < qrCode.size && y >= 0 && y < qrCode.size && qrCode.getModule(x, y);

  for (let y = -margin; y < qrCode.size + margin; y += 2) {
    let row = "";

    for (let x = -margin; x < qrCode.size + margin; x += 1) {
      const topDark = isDark(x, y);
      const bottomDark = isDark(x, y + 1);

      row += topDark ? (bottomDark ? "█" : "▀") : bottomDark ? "▄" : " ";
    }

    rows.push(row);
  }

  return rows.join("\n");
};

export const formatHeadlessServeOutput = (accessInfo: HeadlessServeAccessInfo): string =>
  [
    "iglo.code server is ready.",
    `Connection string: ${accessInfo.connectionString}`,
    `Token: ${accessInfo.token}`,
    `Pairing URL: ${accessInfo.pairingUrl}`,
    "",
    renderTerminalQrCode(accessInfo.pairingUrl),
    "",
  ].join("\n");

const resolveServeConnectionString = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const httpServer = yield* HttpServer.HttpServer;
  return resolveLocalOrigin(
    serverConfig.host,
    resolveListeningPort(httpServer.address, serverConfig.port),
  );
});

// Tailscale's first HTTPS request may take seconds to provision a certificate.
const TAILSCALE_SERVE_ENDPOINT_ATTEMPTS = 5;
const TAILSCALE_SERVE_ENDPOINT_RETRY_DELAY = Duration.seconds(1);

/**
 * The Tailscale Serve HTTPS origin once Serve setup has ended and the address answers as this
 * server. Setup runs beside startup, so reading the address before it ends finds nothing.
 */
const resolveTailscaleServeConnectionString = Effect.fn("resolveTailscaleServeConnectionString")(
  function* (awaitPublished: Effect.Effect<boolean>) {
    const serverConfig = yield* ServerConfig.ServerConfig;
    if (!serverConfig.tailscaleServeEnabled || !(yield* awaitPublished)) {
      return undefined;
    }
    const directEndpoints = yield* DirectEndpoints.DirectEndpoints;
    for (let attempt = 0; attempt < TAILSCALE_SERVE_ENDPOINT_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        yield* Effect.sleep(TAILSCALE_SERVE_ENDPOINT_RETRY_DELAY);
      }
      const served = (yield* directEndpoints.resolve()).find(
        (endpoint) => endpoint.kind === "tailnet" && endpoint.httpBaseUrl.startsWith("https://"),
      );
      if (served) {
        return new URL(served.httpBaseUrl).origin;
      }
    }
    return undefined;
  },
);

const issueHeadlessServeAccessInfo = Effect.fn("issueHeadlessServeAccessInfo")(function* (
  awaitTailscaleServePublished: Effect.Effect<boolean>,
) {
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const connectionString =
    (yield* resolveTailscaleServeConnectionString(awaitTailscaleServePublished)) ??
    (yield* resolveServeConnectionString);
  const issued = yield* serverAuth.issueStartupPairingCredential();

  return {
    connectionString,
    token: issued.credential,
    pairingUrl: buildPairingUrl(connectionString, issued.credential),
  } satisfies HeadlessServeAccessInfo;
});

/**
 * What `iglo.code serve` prints once it is ready. A terminal gets pairing details. The background
 * service's output is its log file, so it gets the address and the command that pairs a device.
 */
export const headlessServeOutput = Effect.fn("headlessServeOutput")(function* (options: {
  readonly serviceManaged: boolean;
  /** Ends with whether Tailscale Serve setup published this server. */
  readonly awaitTailscaleServePublished?: Effect.Effect<boolean>;
}) {
  if (!options.serviceManaged) {
    return formatHeadlessServeOutput(
      yield* issueHeadlessServeAccessInfo(
        options.awaitTailscaleServePublished ?? Effect.succeed(true),
      ),
    );
  }
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const pairCommand =
    baseDir === (yield* resolveBaseDir(undefined))
      ? "iglo.code pair"
      : `iglo.code pair --base-dir ${hostShellWord(yield* HostProcess.Platform, baseDir)}`;
  return [
    "iglo.code server is ready.",
    `Connection string: ${yield* resolveServeConnectionString}`,
    `Run \`${pairCommand}\` on this machine to connect a device.`,
    "",
  ].join("\n");
});
