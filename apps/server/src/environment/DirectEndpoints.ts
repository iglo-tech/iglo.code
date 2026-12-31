import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";

// Stay below the config discovery timeout so slow Tailscale drops only the tailnet name.
const TAILSCALE_ENDPOINT_TIMEOUT = Duration.seconds(3);
/**
 * A Serve name's first HTTPS request makes Tailscale issue its certificate, which
 * takes tens of seconds. Offering addresses to a peer can wait that long; the
 * status read before the probes keeps its own short budget.
 */
export const TAILNET_NAME_PROBE_TIMEOUT = Duration.seconds(60);

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    /** The Tailscale Serve address last found answering as this server, without probing again. */
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** Probes the Tailscale Serve address; the server listens only on loopback, so it is the only one. */
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** The Serve HTTPS address when it answers as this server, even when another process published it. */
    readonly resolveTailnetNames: (options?: {
      /** How long each address may take to answer, apart from reading Tailscale's status. */
      readonly probeTimeout?: Duration.Duration;
    }) => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
  }
>()("t3/environment/DirectEndpoints") {}

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const servedEndpoint = yield* Ref.make<Option.Option<string>>(Option.none());
  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    return Option.match(yield* Ref.get(servedEndpoint), {
      onNone: (): ReadonlyArray<ServerDirectEndpoint> => [],
      onSome: (httpBaseUrl): ReadonlyArray<ServerDirectEndpoint> => [
        { kind: "tailnet", httpBaseUrl },
      ],
    });
  });

  /**
   * The base URLs among `candidates` that answer as this server, in order.
   * Without `probeTimeout`, the status read and the probes share one short budget.
   */
  const answering = (
    candidates: (magicDnsName: string) => ReadonlyArray<string>,
    probeTimeout?: Duration.Duration,
  ) => {
    const probeAll = (magicDnsName: string | null) =>
      Effect.forEach(
        magicDnsName === null ? [] : candidates(magicDnsName),
        (baseUrl) =>
          probeTailscaleHttpsEndpoint({
            baseUrl,
            environmentId,
            ...(probeTimeout === undefined ? {} : { timeout: probeTimeout }),
          }).pipe(Effect.map((result) => (result === "matched" ? [baseUrl] : []))),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((found) => found.flat()));
    const found =
      probeTimeout === undefined
        ? readTailscaleStatus.pipe(
            Effect.flatMap(({ magicDnsName }) => probeAll(magicDnsName)),
            Effect.timeoutOption(TAILSCALE_ENDPOINT_TIMEOUT),
          )
        : readTailscaleStatus.pipe(
            Effect.timeoutOption(TAILSCALE_ENDPOINT_TIMEOUT),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeedNone,
                onSome: ({ magicDnsName }) => Effect.asSome(probeAll(magicDnsName)),
              }),
            ),
          );
    return found.pipe(
      Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
  };

  const serveUrl = (magicDnsName: string) =>
    buildTailscaleHttpsBaseUrl({ magicDnsName, servePort: config.tailscaleServePort });

  const resolve = Effect.gen(function* () {
    // Serve can be off, or front another server; advertise it only once it answers as this one.
    const [servedUrl] = yield* answering((magicDnsName) => [serveUrl(magicDnsName)]);
    yield* Ref.set(servedEndpoint, Option.fromNullishOr(servedUrl));
    return yield* resolveAvailable();
  });

  const resolveTailnetNames = Effect.fnUntraced(function* (probeTimeout?: Duration.Duration) {
    const found = yield* answering((magicDnsName) => [serveUrl(magicDnsName)], probeTimeout);
    return found.map((httpBaseUrl): ServerDirectEndpoint => ({ kind: "tailnet", httpBaseUrl }));
  });

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function () {
      return resolve;
    }),
    resolveTailnetNames: Effect.fn("DirectEndpoints.resolveTailnetNames")(function (options) {
      return resolveTailnetNames(options?.probeTimeout);
    }),
  });
});

export const layer = Layer.effect(DirectEndpoints, make);

/**
 * Starts one full discovery in the caller's scope for a config subscription.
 * `initial` feeds the first snapshot: the settled result, else whichever of it
 * and a fresh bound scan ends first. `updates` delivers the full result later.
 */
export const startDiscovery = Effect.fn("DirectEndpoints.startDiscovery")(function* (
  service: DirectEndpoints["Service"],
) {
  const discovery = yield* Effect.forkScoped(
    service.resolve().pipe(Effect.catchCause(() => service.resolveAvailable())),
    { startImmediately: true },
  );
  return {
    initial: Effect.suspend(() => {
      const settled = discovery.pollUnsafe();
      if (settled?._tag === "Success") return Effect.succeed(settled.value);
      return Effect.race(Fiber.join(discovery), service.resolveAvailable());
    }),
    updates: Stream.fromEffect(Fiber.join(discovery)),
  };
});
