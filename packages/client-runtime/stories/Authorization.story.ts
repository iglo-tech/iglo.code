import { describe, expect, it } from "@effect/vitest";
import { AuthAccessTokenType } from "@t3tools/contracts/auth";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { BearerConnectionTarget, RelayConnectionTarget } from "../src/connection/model.ts";
import { fakeClerkToken } from "../testkit/FakePlatform.ts";
import { createAuthEnvironmentAtoms } from "../src/state/auth.ts";
import {
  makeAtomRuntime,
  reconnectHost,
  recordRpcStream,
  type RpcStreamRecorder,
  type StoryStep,
} from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect(
    "gives a silent loopback host the same 10s authorization timeout as a tailnet one",
    () => {
      const loopback = Story.Host.define("env-auth-loopback", {
        label: "Loopback Auth Box",
        httpBaseUrl: "http://127.0.0.1:4010",
      });
      const tailnet = Story.Host.define("env-auth-tail", {
        label: "Tailnet Auth Box",
        httpBaseUrl: "https://tail-90.tail1234.ts.net",
      });

      return Story.make({
        name: "loopback-auth-timeout",
        hosts: [loopback, tailnet],
      })(
        Story.Host.setHttpSilent(loopback, true),
        Story.Host.setHttpSilent(tailnet, true),
        Auth.startAttempt(loopback, { as: "loopback", kind: "bearer", connectionMethod: "direct" }),
        Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
        Story.advance("3100 millis"),
        Auth.expectAttempt("loopback", "pending"),
        Auth.expectAttempt("tailnet", "pending"),
        Story.advance("7500 millis"),
        Auth.expectAttempt("loopback", { failed: {} }),
        Auth.expectAttempt("tailnet", { failed: {} }),
      );
    },
  );

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const box = Story.Host.define("env-auth-box", {
        label: "Tailnet Auth Box",
        httpBaseUrl: "https://tail-90.tail1234.ts.net",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [box] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(box),
        Auth.rememberCheckedDescriptor(box, { keepHost: true }),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 0 }),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(box, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 2 }),

        // keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(box, { keepHost: false }),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(box, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(box, { keepHost: true, none: true }),
        Auth.authorize(box, { mode: "bearer" }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(box, "impostor-env"),
        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(box, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const box = Story.Host.define("env-auth-box", {
        label: "Tailnet Auth Box",
        httpBaseUrl: "https://tail-90.tail1234.ts.net",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [box] })(
        Auth.seedDirectDpop(box, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(box, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(box),

        Auth.setHostFault(box, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(box, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(box, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(box, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(box, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "direct-dpop" }),
        Auth.expectCounts(box, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "drops the T3 Connect routes of a machine the account no longer lists, and no data",
    () => {
      const connectOnly = Story.Host.define("env-connect-only", {
        label: "Connect Only",
        httpBaseUrl: "https://connect-only.example.test",
        dpopEnabled: true,
      });
      const paired = Story.Host.define("env-also-paired", {
        label: "Also Paired",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const both = [connectOnly, paired];
      const relist = [Story.Relay.refreshDiscovery(), Story.settle(12)];
      const routes = (expected: ReadonlyArray<ReadonlyArray<string>>) =>
        Story.do(`saved routes ${JSON.stringify(expected)}`, (state) => {
          expect(
            both.map(({ environmentId }) =>
              (state.storage.targetsByEnv.get(environmentId) ?? []).map((target) => target._tag),
            ),
          ).toEqual(expected);
        });
      const kept = [["RelayConnectionTarget"], ["BearerConnectionTarget", "RelayConnectionTarget"]];
      const cachedRow = `${connectOnly.environmentId}::usage`;

      return Story.make({ name: "relay-discovery-drops-unlisted", hosts: both })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        ...both.map((box) => Story.Relay.linkHost(box)),
        Story.Relay.refreshDiscovery(),
        ...both.map((box) => Story.Client.awaitConnected(box, { minGeneration: 1 })),
        Story.Client.registerBearer(paired),
        Story.Client.setEnabled(connectOnly, false),
        routes(kept),

        // Neither a failed listing nor another account's removes anything.
        Story.do("the account removes both, and its list does not load", (state) => {
          for (const box of both) state.relay.unlinkHost(box.environmentId);
          state.relay.listFails = true;
          state.storage.queryCache.set(cachedRow, "cached");
        }),
        ...relist,
        routes(kept),
        Story.do("the list loads again", (state) => {
          state.relay.listFails = false;
        }),
        Story.Relay.signIn("account-1", fakeClerkToken("account-2")),
        ...relist,
        routes(kept),

        Story.Relay.signIn("account-1"),
        ...relist,
        routes([[], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({
          absent: [connectOnly],
          present: [paired],
          removedTombstonesEmpty: true,
        }),
        Story.do("cached data stays", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(true);
        }),

        // Linked again, it comes back as a new machine, switched on after a restart too.
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Story.do("switched on", (state) => {
          expect(state.storage.disabledEnvs.size).toBe(0);
        }),

        // Data kept for a dropped machine goes with the account, like that of a listed one.
        Story.do("the account removes it again", (state) => {
          state.relay.unlinkHost(connectOnly.environmentId);
        }),
        ...relist,
        Story.Client.restart(),
        Story.Relay.signOut(),
        Story.do("cached data is gone", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([connectOnly.environmentId]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(false);
        }),
        Auth.expectRegistryState({ present: [paired], removedTombstonesEmpty: true }),

        // Another tab saved it first, with a direct pairing. This one uses it as it is.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        Story.do("another tab saves it", (state) => {
          const { environmentId } = connectOnly;
          state.storage.targetsByEnv.set(environmentId, [
            new BearerConnectionTarget({ environmentId, label: "Paired", connectionId: "tab-2" }),
            new RelayConnectionTarget({ environmentId, label: "Paired" }),
          ]);
        }),
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["BearerConnectionTarget", "RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({ present: [connectOnly, paired] }),
        Story.Relay.signOut(),
        routes([["BearerConnectionTarget"], ["BearerConnectionTarget"]]),
      );
    },
  );

  const tailnetEndpoint = {
    httpBaseUrl: "https://tail-77.tail1234.ts.net",
    wsBaseUrl: "wss://tail-77.tail1234.ts.net",
  };
  const rotatedRelay = "https://deep-relay-v2.example.test";
  const tailnetBox = Story.Host.define("env-dpop-tailnet", {
    label: "Tailnet DPoP Box",
    httpBaseUrl: "https://deep-relay.example.test",
    aliasOrigins: [tailnetEndpoint.httpBaseUrl, rotatedRelay],
    dpopEnabled: true,
    capabilities: { repositoryIdentity: true, connectSessionRenewal: true },
  });
  const learnedTailnet = (name: string, connection?: { readonly directWebSocketHeaders: "dpop" }) =>
    Story.make({
      name,
      ...(connection === undefined ? {} : { connection }),
      initialCloudAccount: { accountId: "account-1" },
      hosts: [tailnetBox],
    });
  const connectRelay = () => [
    Story.Relay.linkHost(tailnetBox),
    Story.Client.registerRelay(tailnetBox),
    Story.Client.awaitConnected(tailnetBox, { minGeneration: 1 }),
  ];
  const uncachedRelay = () => [...connectRelay(), Auth.setRelayDpop(tailnetBox, null)];
  const expectTailnetMint = (...steps: Array<StoryStep>) => {
    let previousToken: string | undefined;
    let requestStart: number;
    let proofStart: number;
    let bootstrapStart: number;
    return [
      Story.do("mark the start of the tailnet mint", (state) => {
        previousToken = state.storage.dpopTokens.get(tailnetBox.environmentId)?.accessToken;
        requestStart = state.host(tailnetBox).httpRequests.length;
        proofStart = state.dpopSigner.proofs.length;
        bootstrapStart = state.relay.bootstrapCredentials.length;
      }),
      ...steps,
      Story.do("verify the tailnet mint and saved relay endpoint", (state) => {
        const url = `${tailnetEndpoint.httpBaseUrl}/oauth/token`;
        const requests = state.host(tailnetBox).httpRequests.slice(requestStart);
        const proofs = state.dpopSigner.proofs
          .slice(proofStart)
          .filter((p) => p.url.endsWith("/oauth/token"));
        const credentials = state.relay.bootstrapCredentials.slice(bootstrapStart);
        expect(credentials).toHaveLength(1);
        expect(proofs).toMatchObject([{ method: "POST", url }]);
        const exchange = requests.findIndex((r) => r.pathname === "/oauth/token");
        expect(requests[exchange]).toMatchObject({
          method: "POST",
          url,
          headers: { dpop: proofs[0]!.proof },
        });
        expect(new URLSearchParams(requests[exchange]!.body ?? "").get("subject_token")).toBe(
          credentials[0],
        );
        expect(requests[exchange - 1]).toMatchObject({
          method: "GET",
          url: `${tailnetEndpoint.httpBaseUrl}/.well-known/t3/environment`,
          cache: "no-store",
        });
        const cached = state.storage.dpopTokens.get(tailnetBox.environmentId);
        expect(cached?.endpoint.httpBaseUrl).toBe(tailnetBox.options.httpBaseUrl);
        expect(cached?.accessToken).not.toBe(previousToken);
      }),
    ];
  };

  it.effect(
    "reuses cached relay DPoP over a learned Tailscale route and refuses token leak on an impersonated origin",
    () => {
      const box = tailnetBox;
      return learnedTailnet("learned-tailnet-dpop-reuse-and-pinning")(
        ...connectRelay(),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: tailnetEndpoint,
          expectHttpBaseUrl: tailnetEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: tailnetEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: tailnetEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: tailnetEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: tailnetEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: tailnetEndpoint.httpBaseUrl }),

        // Without internet the tunnel never delivers the token, so the tailnet still takes it.
        Auth.setRelay(box, { connectFault: { kind: "unavailable" } }),
        Story.Connection.setEndpoint(box, { httpNetworkError: true }),
        Auth.authorize(box, { mode: "dpop", expectFailure: {} }),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: tailnetEndpoint,
          expectHttpBaseUrl: tailnetEndpoint.httpBaseUrl,
        }),
        Story.Connection.setEndpoint(box, { httpNetworkError: false }),

        // One the host refused over the tunnel is not used again, over the tailnet either.
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.setRelay(box, { connectFault: { kind: "unavailable" } }),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
          tokenExchange: { networkError: true },
        }),
        Auth.rememberCounts(box, { origin: tailnetEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", expectFailure: {} }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: tailnetEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: tailnetEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect(
    "mints a learned Tailscale connection token at the Tailscale address after cloud bootstrap",
    () =>
      learnedTailnet("learned-tailnet-mint")(
        ...uncachedRelay(),
        Auth.rememberCounts(tailnetBox),
        ...expectTailnetMint(
          Auth.authorize(tailnetBox, { mode: "dpop", directEndpoint: tailnetEndpoint }),
        ),
        Auth.expectCounts(tailnetBox, {
          relayConnectsDelta: 1,
          descriptorFetchesDelta: 2,
          tokenExchangesDelta: 1,
        }),
        Auth.setHostFault(tailnetBox, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        ...expectTailnetMint(
          Auth.authorize(tailnetBox, { mode: "dpop", directEndpoint: tailnetEndpoint }),
        ),
        Auth.expectCounts(tailnetBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
      ),
  );

  it.effect("mints at the Tailscale address when the socket carries the token in headers", () =>
    learnedTailnet("learned-tailnet-header-mint", { directWebSocketHeaders: "dpop" })(
      ...uncachedRelay(),
      Auth.rememberCounts(tailnetBox),
      ...expectTailnetMint(
        Auth.authorize(tailnetBox, { mode: "dpop", directEndpoint: tailnetEndpoint }),
      ),
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 1, wsTicketFetchesDelta: 0 }),
    ),
  );

  it.effect(
    "withholds the bootstrap credential when the tailnet host changes during bootstrap",
    () =>
      learnedTailnet("learned-tailnet-changed-host")(
        Story.Relay.linkHost(tailnetBox),
        Auth.setRelay(tailnetBox, { gate: "hold" }),
        Auth.rememberCounts(tailnetBox),
        Auth.startAttempt(tailnetBox, {
          as: "tailnet",
          kind: "dpop",
          directEndpoint: tailnetEndpoint,
        }),
        Story.settle(),
        Auth.expectCounts(tailnetBox, { relayConnectsDelta: 1, descriptorFetchesDelta: 1 }),
        Auth.setIdentity(tailnetBox, "someone-else", { origin: tailnetEndpoint.httpBaseUrl }),
        Auth.setRelay(tailnetBox, { gate: "release" }),
        Auth.expectAttempt("tailnet", { failed: { reason: "configuration" } }),
        Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
        Story.do("no token proof for a mismatched host", (state) => {
          expect(state.dpopSigner.proofs.some((proof) => proof.url.endsWith("/oauth/token"))).toBe(
            false,
          );
        }),
      ),
  );

  it.effect("keeps the rotated relay endpoint when an older tailnet mint finishes last", () =>
    learnedTailnet("learned-tailnet-relay-rotation")(
      ...uncachedRelay(),
      Story.HttpAuth.setTokenExchange(tailnetBox, { stall: true }),
      Auth.startAttempt(tailnetBox, {
        as: "tailnet",
        kind: "dpop",
        directEndpoint: tailnetEndpoint,
      }),
      Story.HttpAuth.awaitRequest(tailnetBox, "token"),
      Auth.setHostFault(tailnetBox, { tokenExchange: null }),
      Story.Relay.linkHost(tailnetBox, { httpBaseUrl: rotatedRelay }),
      Auth.authorize(tailnetBox, { mode: "dpop-http", saveTokenAs: "rotated" }),
      Auth.expectAttempt("tailnet", "pending"),
      Story.HttpAuth.setTokenExchange(tailnetBox, null),
      Auth.expectAttempt("tailnet", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(tailnetBox, { relaySameAs: "rotated" }),
      Story.HttpAuth.respond(tailnetBox, "session", { kind: "ok" }),
      Story.HttpAuth.fetch(tailnetBox, "session"),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [`${rotatedRelay}/api/auth/session`],
        relayConnects: 0,
      }),
    ),
  );

  const connectLan = () => [
    ...connectRelay(),
    Auth.setRelayDpop(tailnetBox, { expiresInMs: 120_000 }),
    Story.Connection.pushDiscovery(tailnetBox, {
      directEndpoints: [{ httpBaseUrl: tailnetEndpoint.httpBaseUrl, kind: "tailnet" }],
    }),
    Story.Client.awaitConnected(tailnetBox, { minGeneration: 2 }),
    Story.Connection.expectState(tailnetBox, {
      prepared: { httpBaseUrlContains: tailnetEndpoint.httpBaseUrl },
    }),
    Auth.rememberCounts(tailnetBox),
  ];

  it.effect("renews a rejected HTTP token at the learned Tailscale address", () =>
    learnedTailnet("learned-tailnet-http")(
      ...connectLan(),
      Story.HttpAuth.respond(tailnetBox, "session", { kind: "unauthenticated-once-then-ok" }),
      ...expectTailnetMint(
        Story.HttpAuth.fetch(tailnetBox, "session", { auth: "current-prepared" }),
      ),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [
          `${tailnetEndpoint.httpBaseUrl}/api/auth/session`,
          `${tailnetEndpoint.httpBaseUrl}/api/auth/session`,
        ],
        relayConnects: 1,
        freshDpopTokenOnRetry: true,
      }),
    ),
  );

  it.effect("renews a live socket at the learned Tailscale address before expiry", () =>
    learnedTailnet("learned-tailnet-live-renewal")(
      ...connectLan(),
      ...expectTailnetMint(Story.advance("60 seconds")),
      Auth.expectCounts(tailnetBox, {
        relayConnectsDelta: 1,
        tokenExchangesDelta: 1,
        socketsDelta: 0,
      }),
    ),
  );

  const expectHostRenewals = (label: string, urls: ReadonlyArray<string>) => {
    let start = 0;
    let approved: string | undefined;
    return {
      mark: Story.do(`${label}: remember the approved token`, (state) => {
        start = state.host(tailnetBox).httpRequests.length;
        approved = state.storage.dpopTokens.get(tailnetBox.environmentId)?.accessToken;
      }),
      verify: Story.do(`${label}: verify the renewal requests`, (state) => {
        const exchanges = state
          .host(tailnetBox)
          .httpRequests.slice(start)
          .filter((request) => request.pathname === "/oauth/token");
        expect(exchanges.map((request) => request.url)).toEqual(urls);
        for (const request of exchanges) {
          const form = new URLSearchParams(request.body ?? "");
          expect(form.get("subject_token")).toBe(approved);
          expect(form.get("subject_token_type")).toBe(AuthAccessTokenType);
          expect(form.get("account_token")).toBe("live-sign-in-1");
        }
      }),
    };
  };
  // Never the plain HTTP address, where others on the network could read the sign-in proof.
  const tunnelTokenUrl = `${tailnetBox.options.httpBaseUrl}/oauth/token`;

  it.effect.each([
    { outage: "does not answer", connectFault: { kind: "silent" } },
    { outage: "is unreachable", connectFault: { kind: "network_error" } },
    { outage: "answers 504", connectFault: { kind: "unavailable", status: 504 } },
  ] as const)("renews at the host while the relay $outage", ({ connectFault }) => {
    const live = expectHostRenewals("live socket", [tunnelTokenUrl]);
    const reconnect = expectHostRenewals("reconnect", [tunnelTokenUrl]);
    const tunnel = expectHostRenewals("tunnel", [tunnelTokenUrl]);
    return learnedTailnet(`learned-tailnet-outage-${connectFault.kind}`)(
      ...connectLan(),
      Story.do("the host learned which sign-in this session comes from", (state) => {
        const [login] = state
          .host(tailnetBox)
          .httpRequests.filter((request) => request.pathname === "/oauth/token");
        expect(new URLSearchParams(login?.body ?? "").get("account_session")).toBe("sign-in-1");
      }),
      Auth.setRelay(tailnetBox, { connectFault }),
      live.mark,
      Story.advance("75 seconds"),
      live.verify,
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 1, socketsDelta: 0 }),

      // A device that was away past its token's hour.
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      reconnect.mark,
      Auth.startAttempt(tailnetBox, { as: "away", kind: "dpop", directEndpoint: tailnetEndpoint }),
      Story.settle(),
      Story.advance("12 seconds"),
      Auth.expectAttempt("away", { sharedToken: { count: 1 } }),
      reconnect.verify,

      // The tunnel does not run through the relay, so it keeps working too. A ticket it fails to
      // hand out must not cost the device the token it renews with.
      Auth.setHostFault(tailnetBox, { wsTicket: { status: 503, once: true } }),
      tunnel.mark,
      Auth.startAttempt(tailnetBox, { as: "tunnel", kind: "dpop" }),
      Story.settle(),
      Story.advance("12 seconds"),
      Auth.expectAttempt("tunnel", { sharedToken: { count: 1 } }),
      tunnel.verify,
    );
  });

  const readableAccount = {
    accountId: "account-1",
    clerkToken: ['{"alg":"RS256"}', '{"sub":"account-1"}', "signature"]
      .map((part) => Base64Url.encode(part))
      .join("."),
  };

  it.effect("renews at every host while they all queue for one hung relay request", () => {
    const boxes = [1, 2, 3, 4].map((index) =>
      Story.Host.define(`env-outage-${index}`, {
        label: `Box ${index}`,
        httpBaseUrl: `https://outage-${index}.example.test`,
        dpopEnabled: true,
        capabilities: { repositoryIdentity: true, connectSessionRenewal: true },
      }),
    );
    return Story.make({
      name: "relay-outage-many-hosts",
      // Hosts share one relay token, and queue for it, only when the account is readable.
      initialCloudAccount: readableAccount,
      hosts: boxes,
    })(
      ...boxes.flatMap((box) => [
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Auth.rememberCounts(box),
      ]),
      Story.do("hang the relay's token exchange", (state) => {
        state.relay.tokenExchangeDelay = "1 hour";
      }),
      // The relay's own token lasts 30 minutes, a host's an hour, renewed from a minute before.
      // One hung request at a time takes 10 s, so waiting in line would take the last host 40 s.
      Story.advance("3565 seconds"),
      ...boxes.map((box) => Auth.expectCounts(box, { tokenExchangesDelta: 1, socketsDelta: 0 })),
    );
  });

  it.effect.each([
    {
      answer: "has no tunnel for the host",
      connectFault: { kind: "tunnel_not_enabled" },
      forgets: false,
    },
    { answer: "no longer has the link", connectFault: null, forgets: true },
    {
      answer: "refuses for a reason only newer clients know",
      connectFault: { kind: "unavailable", status: 403 },
      forgets: true,
    },
    {
      answer: "limits requests",
      connectFault: { kind: "unavailable", status: 429 },
      forgets: false,
    },
  ] as const)(
    "never renews at the host when the relay $answer",
    ({ answer, connectFault, forgets }) =>
      learnedTailnet(`learned-tailnet-refused-${answer}`)(
        ...connectRelay(),
        connectFault === null
          ? Story.do("unlink the host at the relay", (state) =>
              state.relay.unlinkHost(tailnetBox.environmentId),
            )
          : Auth.setRelay(tailnetBox, { connectFault }),
        Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
        Auth.rememberCounts(tailnetBox),
        Auth.authorize(tailnetBox, {
          mode: "dpop",
          directEndpoint: tailnetEndpoint,
          expectFailure: {},
        }),
        Auth.authorize(tailnetBox, { mode: "dpop", expectFailure: {} }),
        ...(forgets
          ? [
              // An outage right after the refusal does not bring the approval back.
              Story.Relay.linkHost(tailnetBox),
              Auth.setRelay(tailnetBox, { connectFault: { kind: "unavailable", status: 503 } }),
              Auth.authorize(tailnetBox, {
                mode: "dpop",
                directEndpoint: tailnetEndpoint,
                expectFailure: {},
              }),
            ]
          : []),
        Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 0 }),
      ),
  );

  it.effect("a refusal on one route stops a renewal another route has under way", () => {
    const refuse = [
      Story.do("unlink the host at the relay", (state) =>
        state.relay.unlinkHost(tailnetBox.environmentId),
      ),
      Auth.authorize(tailnetBox, {
        mode: "dpop",
        directEndpoint: tailnetEndpoint,
        expectFailure: {},
      }),
    ];
    const startTunnel = (as: string) => [
      Auth.setRelay(tailnetBox, { connectFault: { kind: "silent" } }),
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      Auth.rememberCounts(tailnetBox),
      Auth.startAttempt(tailnetBox, { as, kind: "dpop" }),
      Story.settle(),
    ];
    return learnedTailnet("refusal-beats-concurrent-renewal")(
      ...connectRelay(),
      // The tunnel route already asked the host, whose answer comes after the refusal and is void.
      Story.HttpAuth.setTokenExchange(tailnetBox, { stall: true }),
      ...startTunnel("asked"),
      Story.advance("16 seconds"),
      Story.HttpAuth.awaitRequest(tailnetBox, "token"),
      ...refuse,
      Story.HttpAuth.setTokenExchange(tailnetBox, null),
      Auth.expectAttempt("asked", { failed: { tag: "ConnectionTransientError" } }),
      Auth.expectDpopCache(tailnetBox, { relayAbsent: true }),

      // The tunnel route already has the host's answer when the other route's refusal arrives.
      Story.Relay.linkHost(tailnetBox),
      Auth.setRelay(tailnetBox, { connectFault: null }),
      Auth.authorize(tailnetBox, { mode: "dpop" }),
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      Auth.setRelay(tailnetBox, { connectFault: { kind: "delay", delay: "2 seconds" } }),
      Auth.startAttempt(tailnetBox, {
        as: "refused",
        kind: "dpop",
        directEndpoint: tailnetEndpoint,
      }),
      Story.settle(),
      Auth.setRelay(tailnetBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.authorize(tailnetBox, { mode: "dpop" }),
      Story.do("unlink the host at the relay", (state) =>
        state.relay.unlinkHost(tailnetBox.environmentId),
      ),
      Story.advance("3 seconds"),
      Auth.expectAttempt("refused", { failed: {} }),
      Auth.expectDpopCache(tailnetBox, { relayAbsent: true }),

      // The tunnel route is still waiting for the relay when the refusal arrives.
      Story.Relay.linkHost(tailnetBox),
      Auth.authorize(tailnetBox, { mode: "dpop" }),
      ...startTunnel("waiting"),
      ...refuse,
      Story.advance("11 seconds"),
      Auth.expectAttempt("waiting", { failed: { tag: "ConnectionTransientError" } }),
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 0 }),
    );
  });

  it.effect("does not renew at the host once the account was signed out elsewhere", () =>
    learnedTailnet("signed-out-elsewhere-in-an-outage")(
      ...connectRelay(),
      Auth.setRelay(tailnetBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      Story.do("sign out elsewhere", (state) => state.platform.signOutElsewhere()),
      Auth.rememberCounts(tailnetBox),
      Auth.authorize(tailnetBox, {
        mode: "dpop",
        directEndpoint: tailnetEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 0 }),
    ),
  );

  it.effect("waits out the outage when the host cannot renew, and never asks an older host", () =>
    learnedTailnet("learned-tailnet-outage-no-renewal")(
      ...connectRelay(),
      Auth.setRelay(tailnetBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      Auth.setHostFault(tailnetBox, { tokenExchange: { status: 401 } }),
      Auth.authorize(tailnetBox, {
        mode: "dpop",
        directEndpoint: tailnetEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Story.Host.configure(tailnetBox, "lose the renewal capability", (host) => {
        const { connectSessionRenewal: _, ...capabilities } = host.descriptor.capabilities;
        host.descriptor = { ...host.descriptor, capabilities };
      }),
      Auth.rememberCounts(tailnetBox),
      Auth.authorize(tailnetBox, {
        mode: "dpop",
        directEndpoint: tailnetEndpoint,
        expectFailure: { tag: "ConnectionTransientError" },
      }),
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 0 }),
      Auth.setHostFault(tailnetBox, { tokenExchange: null }),
      Auth.setRelay(tailnetBox, { connectFault: null }),
      Auth.authorize(tailnetBox, { mode: "dpop", directEndpoint: tailnetEndpoint }),
    ),
  );

  it.effect("does not ask the host again while it is slow to redeem the relay's approval", () =>
    learnedTailnet("slow-host-healthy-relay")(
      ...connectRelay(),
      Auth.setRelayDpop(tailnetBox, { expiresInMs: -1_000 }),
      Auth.setRelay(tailnetBox, { connectFault: { kind: "delay", delay: "8 seconds" } }),
      Story.HttpAuth.setTokenExchange(tailnetBox, { stall: true }),
      Auth.rememberCounts(tailnetBox),
      Auth.startAttempt(tailnetBox, { as: "slow host", kind: "dpop" }),
      Story.settle(),
      Story.advance("8 seconds"),
      Story.HttpAuth.awaitRequest(tailnetBox, "token"),
      // Past the 15 seconds the relay gets to answer.
      Story.advance("8 seconds"),
      Auth.expectCounts(tailnetBox, { tokenExchangesDelta: 1 }),
      Story.HttpAuth.setTokenExchange(tailnetBox, null),
      Auth.expectAttempt("slow host", { sharedToken: { count: 1 } }),
    ),
  );

  it.effect("keeps the relay's late answer when the host can't renew", () => {
    const [stuck, older] = ["stuck", "older"].map((name) =>
      Story.Host.define(`env-late-${name}`, {
        label: name,
        httpBaseUrl: `https://late-${name}.example.test`,
        dpopEnabled: true,
      }),
    ) as [ReturnType<typeof Story.Host.define>, ReturnType<typeof Story.Host.define>];
    const setTokenDelay = (delay: Duration.Input) =>
      Story.do(`the relay's token exchange takes ${String(delay)}`, (state) => {
        state.relay.tokenExchangeDelay = delay;
      });
    return Story.make({
      name: "slow-relay-older-host",
      initialCloudAccount: readableAccount,
      hosts: [stuck, older],
    })(
      ...[stuck, older].flatMap((box) => [
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
      ]),
      // Past the relay's own token, which hosts share and queue for.
      Story.advance("31 minutes"),
      Auth.setRelayDpop(stuck, { expiresInMs: -1_000 }),
      Auth.setRelayDpop(older, { expiresInMs: -1_000 }),
      Auth.rememberCounts(older),
      setTokenDelay("1 hour"),
      Auth.startAttempt(stuck, { as: "stuck", kind: "dpop" }),
      Story.settle(),
      setTokenDelay("7 seconds"),
      Auth.startAttempt(older, { as: "slow", kind: "dpop" }),
      Story.settle(),
      // Ten seconds behind the stuck request and seven for its own. The host is asked at fifteen.
      Story.advance("16 seconds"),
      Auth.expectCounts(older, { tokenExchangesDelta: 0 }),
      Story.advance("2 seconds"),
      Auth.expectAttempt("slow", { sharedToken: { count: 1 } }),
      Auth.expectAttempt("stuck", { failed: {} }),
    );
  });

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // 503 triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // A tunnel that hangs is given up on even if another tab saved a newer token for it since.
        Auth.rememberCounts(box),
        Story.Connection.setEndpoint(box, {
          origin: "https://deep-relay-v2.example.test",
          httpSilent: true,
        }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay.example.test",
            wsBaseUrl: "wss://deep-relay.example.test",
          },
        }),
        Auth.startAttempt(box, { as: "moved", kind: "dpop" }),
        Story.settle(),
        Auth.setRelayDpop(box, { accessToken: "saved-by-another-tab" }),
        Story.advance("3 seconds"),
        Auth.expectAttempt("moved", { sharedToken: { count: 1 } }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.advance("30 seconds"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: {
            tag: "ConnectionTransientError",
            reason: "session-pending",
            failureCause: "sign_in_missing",
          },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry and retries after 5s on 503",
    () => {
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );

  it.effect("a watched access list waits on each new socket, unless Settings reads it", () => {
    const box = Story.Host.define("env-access-list", {
      label: "Access List",
      httpBaseUrl: "http://127.0.0.1:4768",
    });
    const launchQuiet = Deferred.makeUnsafe<void>();
    const registry = AtomRegistry.make();
    const target = { environmentId: box.environmentId, input: null };
    let atoms!: ReturnType<typeof createAuthEnvironmentAtoms>;
    let lists!: RpcStreamRecorder<unknown>;
    let unwatch = () => {};
    let leaveSettings = () => {};
    const watch = Story.do("the watcher mounts", () => {
      unwatch = registry.mount(atoms.watchedAccessChanges(target));
    });
    /** As the watcher's component does, which shows only for a connected host. */
    const reconnect = (generation: number) => [
      Story.do("the host disconnects, and the watcher goes", (state) => {
        unwatch();
        return reconnectHost(state, box, { minGeneration: generation });
      }),
      watch,
    ];
    const expectLists = (total: number, active: number) => [
      Story.settle(12),
      Story.do(`${total} access lists asked for, ${active} open`, () => {
        expect([lists.all.length, lists.activeCount()]).toEqual([total, active]);
      }),
    ];
    const answer = Story.do("the host answers with its list", () => {
      lists.all.at(-1)?.send({
        version: 1,
        revision: lists.all.length,
        type: "snapshot",
        payload: { pairingLinks: [], clientSessions: [] },
      });
    });
    const expectRevision = (revision: number | null) => [
      Story.settle(12),
      Story.do(`the watcher has list ${revision}`, () => {
        const list = registry.get(atoms.watchedAccessChanges(target));
        expect(AsyncResult.getOrElse(list, () => null)?.revision ?? null).toBe(revision);
      }),
    ];
    return Story.make({ name: "watched-access-list", hosts: [box] })(
      Story.do("set up", (state) =>
        Effect.gen(function* () {
          lists = yield* recordRpcStream(state.host(box), WS_METHODS.subscribeAuthAccess);
          atoms = createAuthEnvironmentAtoms(yield* makeAtomRuntime(state), {
            beforeWatchedAccess: Effect.all(
              [Deferred.await(launchQuiet), Effect.sleep("2 seconds")],
              { concurrency: "unbounded", discard: true },
            ),
          });
        }),
      ),
      // A cold launch.
      Story.Client.registerBearer(box),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      watch,
      Story.advance("5 seconds"),
      ...expectLists(0, 0),
      Story.do("the launch is quiet", () => Deferred.succeed(launchQuiet, undefined)),
      ...expectLists(1, 1),
      answer,
      ...expectRevision(1),

      // A short trip to the background, with a socket that is still there.
      Story.Network.wakeup("application-active-probe"),
      Story.advance("5 seconds"),
      Story.Client.expectConnected(box, { generation: 1 }),
      ...expectLists(1, 1),

      // The old list can hold a request that was answered meanwhile, so it must not come back.
      ...reconnect(2),
      ...expectRevision(null),
      Story.advance("1900 millis"),
      ...expectLists(1, 0),
      // Gone again before the list was asked for: the wait starts over.
      ...reconnect(3),
      Story.advance("1900 millis"),
      ...expectLists(1, 0),
      Story.advance("100 millis"),
      ...expectLists(2, 1),
      answer,
      ...expectRevision(2),

      // A resume can replace the socket while the host stays connected, and the watcher mounted.
      Story.Host.setProbeBehavior(box, { mode: "ok", delay: "5 seconds" }),
      Story.Network.wakeup("application-active-probe"),
      Story.advance("200 millis"),
      Story.Client.awaitConnected(box, { minGeneration: 4 }),
      Story.Host.setProbeBehavior(box, { mode: "ok" }),
      ...expectLists(2, 0),

      // Settings does not wait, and the watcher then shares its list.
      Story.do("Settings opens", () => {
        leaveSettings = registry.mount(atoms.accessChanges(target));
      }),
      ...expectLists(3, 1),
      Story.advance("5 seconds"),
      ...expectLists(3, 1),
      ...reconnect(5),
      ...expectLists(4, 1),
      Story.do("Settings closes", () => leaveSettings()),
      ...reconnect(6),
      ...expectLists(4, 0),

      // Nothing is left waiting.
      Story.do("the app closes", () => registry.dispose()),
      Story.advance("5 seconds"),
      ...expectLists(4, 0),
    );
  });
});
