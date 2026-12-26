import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "./DirectEndpoints.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});

const layerTailscaleUp = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(TAILSCALE_STATUS_JSON)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  ),
);

const T3_DESCRIPTOR_BODY = JSON.stringify({
  environmentId: "serve-test",
  label: "Serve test",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
});

const serveProbeResponse = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(status === 200 ? T3_DESCRIPTOR_BODY : null, { status }),
  );

const layerServeProbe = (status: number) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, status))),
  );

const layerServeConfig = () =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host: "127.0.0.1",
      port: 3773,
      tailscaleServePort: 443,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-" })),
    Layer.provide(NodeServices.layer),
    Layer.merge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("serve-test")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
  );

describe("DirectEndpoints Tailscale Serve", () => {
  effectIt.effect(
    "advertises Serve only once it answers as this server, and reuses only a completed result",
    () =>
      Effect.gen(function* () {
        const status = yield* Ref.make(200);
        const finishProbe = yield* Deferred.make<void>();
        const probeStarted = yield* Deferred.make<void>();
        const revalidationStarted = yield* Deferred.make<void>();
        const finishRevalidation = yield* Deferred.make<void>();
        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig(),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Deferred.succeed(probeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishProbe)),
                    Effect.andThen(Ref.get(status)),
                    Effect.tap((status) =>
                      status === 502
                        ? Deferred.succeed(revalidationStarted, undefined).pipe(
                            Effect.andThen(Deferred.await(finishRevalidation)),
                          )
                        : Effect.void,
                    ),
                    Effect.map((status) => serveProbeResponse(request, status)),
                  ),
                ),
              ),
            ),
          ),
        );
        const resolving = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(probeStarted);
        expect(yield* service.resolveAvailable()).toEqual([]);
        yield* Deferred.succeed(finishProbe, undefined);
        const validated = yield* Fiber.join(resolving);
        expect(validated).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Ref.set(status, 502);
        const revalidating = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(revalidationStarted);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Deferred.succeed(finishRevalidation, undefined);
        expect(yield* Fiber.join(revalidating)).toEqual([]);
        expect(yield* service.resolveAvailable()).toEqual([]);
      }),
  );
});

const resolveTailnetNamesWithoutServeSetup = (probeStatus: number) =>
  Effect.flatMap(DirectEndpoints.DirectEndpoints, (service) =>
    Effect.all([service.resolveTailnetNames(), service.resolve()]),
  ).pipe(
    Effect.provide(
      DirectEndpoints.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerServeConfig(), layerTailscaleUp, layerServeProbe(probeStatus)),
        ),
      ),
    ),
  );

describe("DirectEndpoints tailnet names", () => {
  effectIt.effect("finds and advertises a Serve address another process published", () =>
    Effect.gen(function* () {
      const [names, advertised] = yield* resolveTailnetNamesWithoutServeSetup(200);
      expect(names).toEqual([{ kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" }]);
      expect(advertised).toEqual(names);
    }),
  );

  effectIt.effect("finds nothing when the name does not answer as this server", () =>
    Effect.gen(function* () {
      const [names] = yield* resolveTailnetNamesWithoutServeSetup(502);
      expect(names).toEqual([]);
    }),
  );
});

describe("DirectEndpoints tailnet names while a certificate is issued", () => {
  // A renamed node's first HTTPS request makes Tailscale issue its certificate; here it took 37s.
  const CERTIFICATE_DELAY = Duration.seconds(37);
  const resolveSlowServe = (options?: { readonly probeTimeout: Duration.Duration }) =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const service = yield* DirectEndpoints.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerServeConfig(),
            layerTailscaleUp,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Deferred.succeed(probeStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep(CERTIFICATE_DELAY)),
                  Effect.as(serveProbeResponse(request, 200)),
                ),
              ),
            ),
          ),
        ),
      );
      const resolving = yield* Effect.forkScoped(service.resolveTailnetNames(options));
      yield* Deferred.await(probeStarted);
      yield* TestClock.adjust(CERTIFICATE_DELAY);
      return yield* Fiber.join(resolving);
    });

  effectIt.effect("waits for the Serve name when given a probe budget that covers it", () =>
    Effect.gen(function* () {
      expect(
        yield* resolveSlowServe({ probeTimeout: DirectEndpoints.TAILNET_NAME_PROBE_TIMEOUT }),
      ).toEqual([{ kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" }]);
    }),
  );

  effectIt.effect("leaves it out under the short default budget", () =>
    Effect.gen(function* () {
      expect(yield* resolveSlowServe()).toEqual([]);
    }),
  );
});
