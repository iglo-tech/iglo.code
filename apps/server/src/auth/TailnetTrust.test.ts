import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TailnetTrust from "./TailnetTrust.ts";
import { procNetClientUids, tailnetIpAddress } from "./TailnetTrust.ts";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const row = (local: string, remote: string, state: string, uid: number) =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1`;

describe("procNetClientUids", () => {
  // 127.0.0.1:45338 -> 127.0.0.1:4773 is the proxy's end; the reverse row is this server's.
  const tcp = [
    HEADER,
    row("0100007F:12A5", "00000000:0000", "0A", 1000),
    row("0100007F:B11A", "0100007F:12A5", "01", 0),
    row("0100007F:12A5", "0100007F:B11A", "01", 1000),
  ].join("\n");

  it("finds the owner of the connecting socket", () => {
    expect(procNetClientUids([tcp], 0xb11a, 0x12a5)).toEqual([0]);
  });

  it("counts a half-closed socket on the same ports, so it cannot hide behind another", () => {
    const table = [tcp, row("0100007F:B11A", "0100007F:12A5", "05", 1001)].join("\n");
    expect(procNetClientUids([table], 0xb11a, 0x12a5)).toEqual([0, 1001]);
  });

  it("ignores sockets with the same ports off loopback", () => {
    const table = [HEADER, row("0A00000A:B11A", "0B00000A:12A5", "01", 0)].join("\n");
    expect(procNetClientUids([table], 0xb11a, 0x12a5)).toEqual([]);
  });

  it("reads IPv6 tables", () => {
    const tcp6 = [
      HEADER,
      row(
        "0000000000000000FFFF00000100007F:B11A",
        "0000000000000000FFFF00000100007F:12A5",
        "01",
        0,
      ),
      row(
        "00000000000000000000000001000000:B11A",
        "00000000000000000000000001000000:12A5",
        "01",
        0,
      ),
    ].join("\n");
    expect(procNetClientUids(["", tcp6], 0xb11a, 0x12a5)).toEqual([0, 0]);
  });
});

describe("tailnetIpAddress", () => {
  it("accepts only literal tailnet addresses", () => {
    expect(tailnetIpAddress(" 100.66.47.14")).toBe("100.66.47.14");
    expect(tailnetIpAddress("::ffff:100.66.47.14")).toBe("100.66.47.14");
    expect(tailnetIpAddress("fd7a:115c:a1e0::1")).toBe("fd7a:115c:a1e0::1");
    expect(tailnetIpAddress("--flag.ts.net")).toBeUndefined();
    expect(tailnetIpAddress("phone.tail.ts.net")).toBeUndefined();
    expect(tailnetIpAddress("[fd7a:115c:a1e0::1]")).toBeUndefined();
    expect(tailnetIpAddress("192.168.1.5")).toBeUndefined();
  });
});

const OWNER = 42;
const PHONE = "100.66.47.14";
const SERVER_PORT = 4773;
const PROXY_PORT = 45338;

interface Scenario {
  readonly trust?: boolean;
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
  readonly platform?: NodeJS.Platform;
  readonly hostTagged?: boolean;
  readonly peerUser?: number;
  readonly proxyUid?: number;
  readonly serveRoutesHere?: boolean;
}

const encoder = new TextEncoder();
const handle = (stdout: string, code = 0) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(stdout)),
    stderr: Stream.make(encoder.encode(code === 0 ? "" : "peer not found")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

function layerFor(scenario: Scenario) {
  const tailscale = (args: ReadonlyArray<string>) => {
    if (args[0] === "status") {
      return handle(
        JSON.stringify({
          BackendState: "Running",
          Self: { UserID: OWNER, ...(scenario.hostTagged ? { Tags: ["tag:server"] } : {}) },
        }),
      );
    }
    if (args[0] === "whois") {
      return args.at(-1) === PHONE
        ? handle(
            JSON.stringify({
              Node: { User: scenario.peerUser ?? OWNER, ComputedName: "pixel" },
            }),
          )
        : handle("", 1);
    }
    return handle(
      JSON.stringify(
        scenario.serveRoutesHere === false
          ? {}
          : {
              Web: {
                "box.tail.ts.net:443": {
                  Handlers: { "/": { Proxy: `http://127.0.0.1:${SERVER_PORT}` } },
                },
              },
            },
      ),
    );
  };
  const proxyRow = row(
    `0100007F:${PROXY_PORT.toString(16).toUpperCase()}`,
    `0100007F:${SERVER_PORT.toString(16).toUpperCase()}`,
    "01",
    scenario.proxyUid ?? 0,
  );
  return TailnetTrust.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.ServerSettingsService.layerTest({
          trustTailnetDevices: scenario.trust ?? true,
        }),
        ManagedPolicy.layerTest(scenario.policy),
        Layer.succeed(ServerConfig.ServerConfig, {
          host: undefined,
        } as unknown as ServerConfig.ServerConfig["Service"]),
        FileSystem.layerNoop({
          readFileString: (path) =>
            Effect.succeed(path === "/proc/net/tcp" ? `${HEADER}\n${proxyRow}` : HEADER),
        }),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.succeed(
              tailscale((command as unknown as { readonly args: ReadonlyArray<string> }).args),
            ),
          ),
        ),
        Layer.succeed(HostProcess.Platform, scenario.platform ?? "linux"),
      ),
    ),
  );
}

const request = (input: {
  readonly peer: string;
  readonly headers?: Readonly<Record<string, string>>;
}) =>
  ({
    headers: input.headers ?? {},
    source: {
      socket: { remoteAddress: input.peer, remotePort: PROXY_PORT, localPort: SERVER_PORT },
    },
  }) as unknown as HttpServerRequest.HttpServerRequest;

const direct = request({ peer: PHONE });
const viaServe = (forwardedFor: string) =>
  request({
    peer: "127.0.0.1",
    headers: { "x-forwarded-for": forwardedFor, "tailscale-user-login": "owner@example.com" },
  });

const identify = (scenario: Scenario, input: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const trust = yield* TailnetTrust.TailnetTrust;
    return yield* trust.identify(input);
  }).pipe(Effect.provide(layerFor(scenario)));

describe("TailnetTrust.identify", () => {
  it.effect("lets in the owner's device on its tailnet address", () =>
    Effect.gen(function* () {
      expect(yield* identify({}, direct)).toEqual(Option.some({ machineName: "pixel" }));
    }),
  );

  it.effect("refuses another user's device, and every device of a tagged host", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* identify({ peerUser: 7 }, direct))).toBe(true);
      expect(Option.isNone(yield* identify({ hostTagged: true }, direct))).toBe(true);
    }),
  );

  it.effect("refuses everyone when switched off or when policy keeps remote clients out", () =>
    Effect.gen(function* () {
      expect(Option.isNone(yield* identify({ trust: false }, direct))).toBe(true);
      expect(
        Option.isNone(
          yield* identify(
            {
              policy: {
                schemaVersion: 1,
                organization: "Example",
                limits: { clients: ["desktop"] },
              },
            },
            direct,
          ),
        ),
      ).toBe(true);
    }),
  );

  it.effect("believes Tailscale Serve's forwarded caller only from tailscaled", () =>
    Effect.gen(function* () {
      expect(yield* identify({}, viaServe(`1.2.3.4, ${PHONE}`))).toEqual(
        Option.some({ machineName: "pixel" }),
      );
      // A same-user forwarder (ssh -R, a dev proxy) passes a remote caller's headers through.
      expect(Option.isNone(yield* identify({ proxyUid: 1000 }, viaServe(PHONE)))).toBe(true);
      expect(Option.isNone(yield* identify({ serveRoutesHere: false }, viaServe(PHONE)))).toBe(
        true,
      );
      expect(Option.isNone(yield* identify({ platform: "darwin" }, viaServe(PHONE)))).toBe(true);
      // Serve appends the real caller last, so an owner address earlier in the list is ignored.
      expect(Option.isNone(yield* identify({}, viaServe(`${PHONE}, 100.70.0.9`)))).toBe(true);
      const withoutServeHeaders = request({
        peer: "127.0.0.1",
        headers: { "x-forwarded-for": PHONE },
      });
      expect(Option.isNone(yield* identify({}, withoutServeHeaders))).toBe(true);
    }),
  );
});
