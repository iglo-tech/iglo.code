import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentHttpApi,
  AuthSessionId,
  EnvironmentId,
  type AuthMcpClientAccess,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../auth/mcpOAuthHttp.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudLink from "../cloud/CloudLink.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as OwnLinkOrigins from "./OwnLinkOrigins.ts";
import * as PeerHttp from "./http.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerLinksHttp from "./peerLinksHttp.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

class PeerTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLinks)
  .add(EnvironmentHttpApi.groups.peerLink) {}

const unusedCloudLink = (method: string) => () => Effect.die(`unused CloudLink.${method}`);

const layerUnlinkedCloudLink = Layer.succeed(
  CloudLink.CloudLink,
  CloudLink.CloudLink.of({
    linkProof: unusedCloudLink("linkProof"),
    applyRelayConfig: unusedCloudLink("applyRelayConfig"),
    linkState: () =>
      Effect.succeed({
        linked: false,
        cloudUserId: null,
        relayUrl: null,
        relayIssuer: null,
        publishAgentActivity: false,
      }),
    unlink: unusedCloudLink("unlink"),
    updatePreferences: unusedCloudLink("updatePreferences"),
    updateLiveActivityPreference: unusedCloudLink("updateLiveActivityPreference"),
    answerHealthRequest: unusedCloudLink("answerHealthRequest"),
    mintCredential: unusedCloudLink("mintCredential"),
    reconcileDesiredLinkIfStillDesired: unusedCloudLink("reconcileDesiredLinkIfStillDesired"),
    linkFromHostRequest: unusedCloudLink("linkFromHostRequest"),
    registerManagedTunnelRecovery: unusedCloudLink("registerManagedTunnelRecovery"),
    recoverManagedTunnel: unusedCloudLink("recoverManagedTunnel"),
    startManagedTunnelIfOriginConfirmed: unusedCloudLink("startManagedTunnelIfOriginConfirmed"),
    releaseManagedTunnelOnShutdown: unusedCloudLink("releaseManagedTunnelOnShutdown"),
  }),
);

export const descriptorOf = (
  environmentId: string,
  label: string,
  capabilities: Partial<ExecutionEnvironmentDescriptor["capabilities"]> = {},
): ExecutionEnvironmentDescriptor => ({
  environmentId: EnvironmentId.make(environmentId),
  label,
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    mcpModeLimitHeader: true,
    linkFence: true,
    peerLinkReciprocal: true,
    ...capabilities,
  },
});

/** An environment's own sessions and pairing links, on a database and secret store of its own. */
export const layerEnvironmentAuth = (prefix: string) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(Sqlite.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

/**
 * The environment a link points at, as it runs: its descriptor, MCP OAuth,
 * `/mcp` behind the real client authenticator, and its own links with the
 * reciprocal endpoints, on a real socket. The descriptor can be swapped, as
 * when its address comes to answer as another environment.
 */
export const servePeer = <E, R, E2 = never, R2 = never>(
  initial: ExecutionEnvironmentDescriptor,
  tools: Layer.Layer<never, E, R>,
  /** More of its HTTP routes, whose handlers get the same auth and settings. */
  routes: Layer.Layer<never, E2, R2> = Layer.empty,
  secrets: typeof ServerSecretStore.layer = ServerSecretStore.layer,
) =>
  Effect.gen(function* () {
    const descriptor = yield* Ref.make(initial);
    const bearers = yield* Ref.make<ReadonlyArray<string>>([]);
    const probes = yield* Ref.make(0);
    const asleep = yield* Ref.make(false);
    const unanswered = yield* Queue.unbounded<void>();
    const wake = yield* Deferred.make<void>();
    // Where this peer answers for an environment that links back to it; set once the socket is up.
    const ownOrigins = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Ref.get(descriptor).pipe(Effect.map((current) => current.environmentId)),
      getDescriptor: Ref.get(descriptor),
    });
    const layerLinks = PeerLinks.layer.pipe(
      // Peers here are served on 127.0.0.1, so only `localhost` stands for this machine.
      Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host: string) => host === "localhost")),
      Layer.provide(Layer.succeed(OwnLinkOrigins.OwnLinkOrigins, { origins: Ref.get(ownOrigins) })),
      // The same auth instance the peer's OAuth issues with, by layer memoization.
      Layer.provide(EnvironmentAuth.layer),
    );
    const authContext = yield* Layer.mergeAll(EnvironmentAuth.layer, layerLinks).pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      // Merged, so tests can reach the same in-memory database through `sql`.
      Layer.provideMerge(Sqlite.layerMemory),
      Layer.provideMerge(secrets),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-peer-" })),
      Layer.provideMerge(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
      ),
      Layer.fresh,
      Layer.build,
    );
    const layerRecordBearers = HttpRouter.middleware(
      (httpEffect) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.url.startsWith("/.well-known/t3/environment")) {
            yield* Ref.update(probes, (count) => count + 1);
            if (yield* Ref.get(asleep)) {
              yield* Queue.offer(unanswered, undefined);
              yield* Deferred.await(wake);
              return yield* Effect.die("the peer was closed while asleep");
            }
          }
          const authorization = request.headers.authorization;
          if (authorization !== undefined) {
            yield* Ref.update(bearers, (seen) => [...seen, authorization]);
          }
          return yield* httpEffect;
        }),
      { global: true },
    );
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(PeerTestApi).pipe(
        Layer.provide(
          McpOAuthHttp.layer.pipe(
            Layer.provide(McpOAuth.layer),
            Layer.provide(layerUnlinkedCloudLink),
          ),
        ),
        Layer.provide(PeerLinksHttp.layer),
        Layer.provide(PeerLinksHttp.layerPeerLinkAuthenticated),
        Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(tools).pipe(
        Layer.provide(McpSessionRegistryTestkit.layer),
        Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      ),
      routes,
    ).pipe(
      Layer.provide(layerRecordBearers),
      Layer.provide(layerEnvironment),
      Layer.provide(Layer.succeedContext(authContext)),
    );
    // Fresh, so the peer never shares a toolkit or MCP server with the
    // environment that links to it in the same test.
    yield* HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.build,
    );
    // An unanswered request would hold the server open past the test.
    yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
    const address = (yield* HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    const url = `http://127.0.0.1:${address.port}`;
    yield* Ref.set(ownOrigins, [url]);
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    return {
      url,
      auth,
      /** Its database, for tests that seed rows a live run would not. */
      sql: Context.get(authContext, SqlClient.SqlClient),
      /** Its links, as its own Settings and agents see them. */
      links: Context.get(authContext, PeerLinks.PeerLinks),
      settings: Context.get(authContext, ServerSettings.ServerSettingsService),
      descriptor,
      bearers,
      /** Where it says it answers, as its reciprocal offers carry. */
      ownOrigins,
      /** How often its descriptor was asked for, as a probe of whether it answers. */
      probes,
      /** While set, its descriptor never answers, as a machine that is asleep. */
      asleep,
      /** One entry per descriptor request it left unanswered while asleep. */
      unanswered,
      /** The sessions linking created there, which its Connections lists. */
      linkedSessions: auth
        .listSessions()
        .pipe(
          Effect.map((sessions) =>
            sessions.filter((session) => session.client.label?.startsWith("iglo.code · ")),
          ),
        ),
    };
  });

export type ServedPeer = Effect.Success<ReturnType<typeof servePeer>>;

/**
 * The environment that links: its own database and secret store, reaching
 * peers over plain HTTP. It serves nothing, so a peer has no address to link
 * back to; its links are one way.
 */
export const layerLinkingEnvironment = <E = never>(
  descriptor: ExecutionEnvironmentDescriptor,
  secrets: typeof ServerSecretStore.layer = ServerSecretStore.layer,
  database: Layer.Layer<
    SqlClient.SqlClient,
    E | Layer.Error<typeof Sqlite.layerMemory>
  > = Sqlite.layerMemory,
  settings = ServerSettings.layerTest(),
) =>
  PeerMcpClient.layer.pipe(
    Layer.provideMerge(
      PeerLinks.layer.pipe(
        // Peers here are served on 127.0.0.1, so only `localhost` stands for this machine.
        Layer.provide(
          Layer.succeed(OwnLinkOrigins.OwnLinkOrigins, {
            origins: Effect.succeed<ReadonlyArray<string>>([]),
          }),
        ),
        // The one-time code a reciprocal offer would carry, against a real pairing store.
        Layer.provide(
          EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provideMerge(ServerEnvironment.layerIdentity),
          ),
        ),
      ),
    ),
    Layer.provideMerge(settings),
    Layer.provideMerge(database),
    Layer.provideMerge(secrets),
    Layer.provide(FetchHttpClient.layer),
    // Peers here are served on 127.0.0.1, so only `localhost` stands for this machine.
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
    // Services that act for this environment, such as delegation, name it too.
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(descriptor.environmentId),
        getDescriptor: Effect.succeed(descriptor),
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-peer-link-here-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );

/**
 * Links `links` to `peer` with a fresh pairing code from it, one way. Every link made through
 * `link` is full access, so a lower one goes in the way an older peer's reciprocal offer does.
 */
export const linkTo = (
  links: PeerLinks.PeerLinks["Service"],
  peer: ServedPeer,
  access: AuthMcpClientAccess = "auto",
) =>
  Effect.gen(function* () {
    const pairing = yield* peer.auth.issuePairingCredential();
    if (access === "full-access") {
      return yield* links.link({
        url: peer.url,
        pairingCode: pairing.credential,
        reciprocal: false,
      });
    }
    const described = yield* Ref.get(peer.descriptor);
    return yield* links.acceptReciprocal(
      {
        sessionId: AuthSessionId.make("session:older-peer"),
        peerEnvironmentId: described.environmentId,
      },
      {
        environmentId: described.environmentId,
        label: described.label,
        urls: [peer.url],
        pairingCode: pairing.credential,
        access,
      },
    );
  });
