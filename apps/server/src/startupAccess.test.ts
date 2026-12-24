import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import { resolveBaseDir } from "./os-jank.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import * as ServerSettings from "./serverSettings.ts";
import {
  formatHeadlessServeOutput,
  headlessServeOutput,
  loopbackUrlHostForAddress,
  resolveLocalOrigin,
} from "./startupAccess.ts";

it("names the bound loopback address instead of localhost", () => {
  expect(resolveLocalOrigin(undefined, 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("0.0.0.0", 3773)).toBe("http://127.0.0.1:3773");
  expect(resolveLocalOrigin("[::]", 3773)).toBe("http://[::1]:3773");
  expect(resolveLocalOrigin("::1", 3773)).toBe("http://[::1]:3773");
});

it("targets the bound interface when the listener binds a specific address", () => {
  const hostFor = (ip: string) =>
    loopbackUrlHostForAddress(NetAddress.inetAddressFromIpStringUnsafe(ip, 3773));

  expect(hostFor("0.0.0.0")).toBe("127.0.0.1");
  expect(hostFor("::")).toBe("127.0.0.1");
  expect(hostFor("::1")).toBe("[::1]");
  expect(hostFor("127.0.0.1")).toBe("127.0.0.1");
  expect(hostFor("127.0.0.2")).toBe("127.0.0.2");
});

it("prints the pairing URL without an app link", () => {
  const pairingUrl = "https://desk.tail1234.ts.net/pair#token=ABC123";
  const output = formatHeadlessServeOutput({
    connectionString: "https://desk.tail1234.ts.net",
    token: "ABC123",
    pairingUrl,
  });

  expect(output).toContain(`Pairing URL: ${pairingUrl}`);
  expect(output).not.toContain("App link");
  expect(output).not.toContain("t3code://");
});

describe("headlessServeOutput", () => {
  const layerHttpServer = Layer.succeed(
    HttpServer.HttpServer,
    HttpServer.make({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
      serve: () => Effect.void,
    }),
  );

  const layerHeadlessServe = (options?: {
    readonly configOverrides?: Partial<ServerConfig.ServerConfig["Service"]>;
    readonly resolveEndpoints?: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly onCredentialIssued?: (credential: string) => void;
  }) => {
    const resolveEndpoints = options?.resolveEndpoints ?? (() => Effect.succeed([]));
    const layerConfig = Layer.effect(
      ServerConfig.ServerConfig,
      Effect.map(ServerConfig.ServerConfig, (config) => ({
        ...config,
        ...options?.configOverrides,
      })),
    ).pipe(
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-startup-access-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    const layerAuth = Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.map(EnvironmentAuth.EnvironmentAuth, (real) =>
        EnvironmentAuth.EnvironmentAuth.of({
          ...real,
          issueStartupPairingCredential: () =>
            real.issueStartupPairingCredential().pipe(
              Effect.tap((issued) =>
                Effect.sync(() => {
                  options?.onCredentialIssued?.(issued.credential);
                }),
              ),
            ),
        }),
      ),
    ).pipe(
      Layer.provide(EnvironmentAuth.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(Sqlite.layerMemory),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return Layer.mergeAll(
      layerAuth,
      layerHttpServer,
      NodeServices.layer,
      Layer.succeed(
        DirectEndpoints.DirectEndpoints,
        DirectEndpoints.DirectEndpoints.of({
          resolve: resolveEndpoints,
          resolveAvailable: resolveEndpoints,
          resolveTailnetNames: () => Effect.succeed([]),
        }),
      ),
    );
  };

  const expectIssuedCredentialInOutput = (
    text: string,
    expectedOrigin: string,
    issuedCredentials: ReadonlyArray<string>,
  ) => {
    expect(issuedCredentials).toHaveLength(1);
    const credential = issuedCredentials[0]!;
    const tokenMatch = /^Token: (.+)$/m.exec(text);
    const pairingUrlMatch = /^Pairing URL: (\S+)$/m.exec(text);
    expect(tokenMatch?.[1]).toBe(credential);
    expect(pairingUrlMatch?.[1]).toBeDefined();
    const pairingUrl = new URL(pairingUrlMatch![1]!);
    expect(pairingUrl.origin).toBe(expectedOrigin);
    expect(pairingUrl.pathname).toBe("/pair");
    expect(new URLSearchParams(pairingUrl.hash.slice(1)).get("token")).toBe(credential);
  };

  const output = (
    serviceManaged: boolean,
    configOverrides: Partial<ServerConfig.ServerConfig["Service"]> = {},
  ) => {
    const issuedCredentials: Array<string> = [];
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const text = yield* headlessServeOutput({ serviceManaged });
      const issued = (yield* auth.listPairingLinks({ excludeSubjects: [] })).length;
      return { text, issued, issuedCredentials };
    }).pipe(
      Effect.provide(
        layerHeadlessServe({
          configOverrides,
          onCredentialIssued: (credential) => void issuedCredentials.push(credential),
        }),
      ),
    );
  };

  it.effect("prints pairing details for a server run in a terminal", () =>
    Effect.gen(function* () {
      const { text, issued, issuedCredentials } = yield* output(false);
      expect(issued).toBe(1);
      expectIssuedCredentialInOutput(text, "http://127.0.0.1:3773", issuedCredentials);
    }),
  );

  it.effect("prints the Tailscale Serve address when Serve publishes this server", () =>
    Effect.gen(function* () {
      const servedUrl = "https://devbox.tail1234.ts.net:8443";
      const issuedCredentials: Array<string> = [];
      const text = yield* headlessServeOutput({ serviceManaged: false }).pipe(
        Effect.provide(
          layerHeadlessServe({
            configOverrides: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
            resolveEndpoints: () => Effect.succeed([{ kind: "tailnet", httpBaseUrl: servedUrl }]),
            onCredentialIssued: (credential) => void issuedCredentials.push(credential),
          }),
        ),
      );
      expectIssuedCredentialInOutput(text, servedUrl, issuedCredentials);
    }),
  );

  const serveOutput = (awaitTailscaleServePublished: Effect.Effect<boolean>) =>
    Effect.gen(function* () {
      const servedUrl = "https://devbox.tail1234.ts.net:8443/";
      let resolved = 0;
      const issuedCredentials: Array<string> = [];
      const fiber = yield* headlessServeOutput({
        serviceManaged: false,
        awaitTailscaleServePublished,
      }).pipe(
        Effect.provide(
          layerHeadlessServe({
            configOverrides: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
            resolveEndpoints: () =>
              Effect.sync(() => {
                resolved += 1;
                return [{ kind: "tailnet", httpBaseUrl: servedUrl }];
              }),
            onCredentialIssued: (credential) => void issuedCredentials.push(credential),
          }),
        ),
        Effect.forkChild({ startImmediately: true }),
      );
      return { fiber, resolved: () => resolved, issuedCredentials };
    });

  it.effect("waits for Tailscale Serve setup before reading the Serve address", () =>
    Effect.gen(function* () {
      const published = yield* Deferred.make<boolean>();
      const { fiber, resolved, issuedCredentials } = yield* serveOutput(Deferred.await(published));
      // Longer than any wait the output could give up after: only setup ending releases it.
      yield* TestClock.adjust("10 minutes");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(resolved()).toBe(0);

      yield* Deferred.succeed(published, true);
      const text = yield* Fiber.join(fiber);
      expect(text).toContain("Connection string: https://devbox.tail1234.ts.net:8443\n");
      expectIssuedCredentialInOutput(
        text,
        "https://devbox.tail1234.ts.net:8443",
        issuedCredentials,
      );
      expect(text).not.toContain("plain HTTP");
    }),
  );

  it.effect("prints the bound address when Tailscale Serve setup did not publish", () =>
    Effect.gen(function* () {
      const { fiber, resolved, issuedCredentials } = yield* serveOutput(Effect.succeed(false));
      const text = yield* Fiber.join(fiber);
      expect(resolved()).toBe(0);
      expectIssuedCredentialInOutput(text, "http://127.0.0.1:3773", issuedCredentials);
    }),
  );

  it.effect("prints the address and the pair command for the background service", () =>
    Effect.gen(function* () {
      const { text, issued, issuedCredentials } = yield* output(true, {
        baseDir: yield* resolveBaseDir(undefined),
      });
      expect(issued).toBe(0);
      expect(issuedCredentials).toEqual([]);
      expect(text).not.toContain("oken");
      expect(text).toBe(
        [
          "iglo.code server is ready.",
          "Connection string: http://127.0.0.1:3773",
          "Run `iglo.code pair` on this machine to connect a device.",
          "",
        ].join("\n"),
      );
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.HomeDirectory, "/home/tester"),
    ),
  );

  it.effect("names the service's T3 home in the pair command when it is not the default", () =>
    Effect.gen(function* () {
      const { text } = yield* output(true, { baseDir: "/srv/t3 home" });
      expect(text).toContain("Run `iglo.code pair --base-dir '/srv/t3 home'` on this machine");
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, "/home/tester")),
  );
});
