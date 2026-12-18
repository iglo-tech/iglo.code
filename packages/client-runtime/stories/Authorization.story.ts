import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect("enforces address-class authorization timeouts (3s loopback vs 10s tailnet)", () => {
    const loopback = Story.Host.define("env-auth-loopback", {
      label: "Loopback Auth Box",
      httpBaseUrl: "http://127.0.0.1:4010",
    });
    const tailnet = Story.Host.define("env-auth-tail", {
      label: "Tailnet Auth Box",
      httpBaseUrl: "https://tail-90.tail1234.ts.net",
    });

    return Story.make({
      name: "address-class-auth-timeouts",
      hosts: [loopback, tailnet],
    })(
      Story.Host.setHttpSilent(loopback, true),
      Story.Host.setHttpSilent(tailnet, true),
      Auth.startAttempt(loopback, { as: "loopback", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("loopback", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
    );
  });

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
    "reuses cached relay DPoP over a learned Tailscale route and refuses token leak on an impersonated origin",
    () => {
      const box = Story.Host.define("env-dpop-tailnet", {
        label: "Tailnet DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://tail-77.tail1234.ts.net"],
        dpopEnabled: true,
      });
      const tailnetEndpoint = {
        httpBaseUrl: "https://tail-77.tail1234.ts.net",
        wsBaseUrl: "wss://tail-77.tail1234.ts.net",
      };

      return Story.make({
        name: "learned-tailnet-dpop-reuse-and-pinning",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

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
      );
    },
  );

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
});
