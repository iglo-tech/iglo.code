import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { FakeWebSocket } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

interface RoutingBenchmarkMetric {
  readonly id: string;
  readonly label: string;
  readonly unit: "ms" | "count";
  readonly observed: number;
  readonly ceiling: number;
}

const ROUTING_CEILINGS = {
  // A network change dials a replacement at once, so neither waits for the old socket's probe
  // (3s on loopback, 15s on a tailnet). The relay also waits out the tailnet's 500ms head start.
  "failover-local-to-tailnet-ms": 700,
  "failover-tailnet-to-relay-ms": 1_200,
  "failover-open-sockets": 1,
  "flapping-local-drops-in-10m": 2,
  "refused-local-http-requests-in-30m": 15,
  "silent-local-tailnet-http-probes-in-30m": 10,
  // The direct route is loopback: a 2.5s check, then the ordinary 10s, as a silent server may be busy.
  "relay-refused-dead-direct-attempt-ms": 12_500,
  "relay-refused-dead-direct-http-probes": 4,
  "mobile-long-resume-dead-socket-ms": 1_500,
  "mobile-long-resume-open-sockets": 1,
  "cold-start-remembered-route-ms": 150,
  "cold-start-dual-local-same-tier-ms": 150,
  "reconnect-silent-local-answering-tailnet-ms": 500,
  "disposal-open-sockets-after-disable": 0,
  "disposal-idle-requests-in-5m": 0,
} as const;

function formatValue(value: number, unit: "ms" | "count"): string {
  return unit === "ms" ? `${value.toLocaleString("en-US")} ms` : value.toLocaleString("en-US");
}

function renderMarkdownReport(metrics: ReadonlyArray<RoutingBenchmarkMetric>): string {
  const lines = [
    "### Client multi-route failover, anti-flapping & connection hygiene",
    "",
    "| Metric | Observed | Ceiling | Headroom | Status |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const m of metrics) {
    const headroom = m.ceiling - m.observed;
    const headroomText =
      headroom >= 0 ? `+${formatValue(headroom, m.unit)}` : `-${formatValue(-headroom, m.unit)}`;
    const status = m.observed <= m.ceiling ? "PASS" : "FAIL";
    lines.push(
      `| ${m.label} | ${formatValue(m.observed, m.unit)} | ${formatValue(m.ceiling, m.unit)} | ${headroomText} | ${status} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

const countOpenSockets = (sockets: ReadonlyArray<FakeWebSocket>) =>
  sockets.filter(
    (s) => s.readyState === FakeWebSocket.OPEN || s.readyState === FakeWebSocket.CONNECTING,
  ).length;

const measureTimeUntil = <E>(waiter: Effect.Effect<void, E>, stepMs: number, maxSteps: number) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const fiber = yield* waiter.pipe(
      Effect.andThen(Clock.currentTimeMillis),
      Effect.forkScoped({ startImmediately: true }),
    );
    for (let i = 0; i < maxSteps && fiber.pollUnsafe() === undefined; i += 1) {
      yield* TestClock.adjust(`${stepMs} millis`);
    }
    if (fiber.pollUnsafe() === undefined) {
      yield* Fiber.interrupt(fiber);
      return yield* Effect.die(
        new Error(`measureTimeUntil exceeded virtual budget of ${stepMs * maxSteps} ms`),
      );
    }
    const doneAt = yield* Fiber.join(fiber);
    return doneAt - start;
  });

const measureThreeTierFailover = Effect.fn("routingBenchmark.threeTierFailover")(function* () {
  const localOrigin = "http://127.0.0.1:30170";
  const tailnetOrigin = "https://tail-70.tail1234.ts.net";
  const relayOrigin = "https://tunnel-tier3.example.test";
  const box = Story.Host.define("bench-tier3", {
    label: "3-Tier Box",
    httpBaseUrl: localOrigin,
    aliasOrigins: [tailnetOrigin, relayOrigin],
  });

  let localToTailnetMs = 0;
  let tailnetToRelayMs = 0;
  let maxOpenSockets = 0;

  yield* Story.make({
    name: "bench-3-tier-failover",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.Client.registerBearer(box, {
      httpBaseUrl: localOrigin,
      connectionId: "bearer:local-tier3",
    }),
    Story.Client.registerBearer(box, {
      httpBaseUrl: tailnetOrigin,
      connectionId: "bearer:tail-tier3",
    }),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do(
      "blackhole loopback -> failover to Tailnet, then blackhole Tailnet -> failover to Relay",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
            localOrigin,
          );

          // 1. Blackhole loopback (leave home Wi-Fi) + network-changed -> failover to Tailnet.
          host.endpointBehavior(localOrigin).httpSilent = true;
          host.endpointBehavior(localOrigin).socketSilent = true;
          yield* state.platform.emitWakeup("network-changed");
          localToTailnetMs = yield* measureTimeUntil(
            state
              .awaitState(box.environmentId, (s) => s.phase === "connected" && s.generation >= 2)
              .pipe(Effect.asVoid),
            100,
            400,
          );
          expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
            tailnetOrigin,
          );
          yield* TestClock.adjust("500 millis");
          maxOpenSockets = Math.max(maxOpenSockets, countOpenSockets(host.sockets));

          // 2. Blackhole Tailnet + network-changed -> failover to Relay.
          host.endpointBehavior(tailnetOrigin).httpSilent = true;
          host.endpointBehavior(tailnetOrigin).socketSilent = true;
          yield* state.platform.emitWakeup("network-changed");
          tailnetToRelayMs = yield* measureTimeUntil(
            state
              .awaitState(box.environmentId, (s) => s.phase === "connected" && s.generation >= 3)
              .pipe(Effect.asVoid),
            100,
            400,
          );
          expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );
          yield* TestClock.adjust("500 millis");
          maxOpenSockets = Math.max(maxOpenSockets, countOpenSockets(host.sockets));
        }),
    ),
  );

  return { localToTailnetMs, tailnetToRelayMs, maxOpenSockets };
});

const measureFlappingLocalOver10m = Effect.fn("routingBenchmark.flappingLocal")(function* () {
  const localOrigin = "http://127.0.0.1:30171";
  const relayOrigin = "https://tunnel-flap.example.test";
  const box = Story.Host.define("bench-flap", {
    label: "Flapping loopback Box",
    httpBaseUrl: localOrigin,
    aliasOrigins: [relayOrigin],
  });

  let localDropsIn10m = 0;

  yield* Story.make({
    name: "bench-flapping-local",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do(
      "start on Relay while loopback is down, then make loopback flap every 500ms for 10m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          host.endpointBehavior(localOrigin).httpSilent = true;
          host.endpointBehavior(localOrigin).socketSilent = true;
          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: localOrigin,
            connectionId: "bearer:local-flap",
          }).run(state);
          yield* Story.Client.registerRelay(box).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );

          // loopback starts answering HTTP 200 and opening WS, then drops 500ms after connecting.
          host.endpointBehavior(localOrigin).httpSilent = false;
          host.endpointBehavior(localOrigin).socketSilent = false;
          yield* state.platform.emitWakeup("network-changed");

          // Simulate 10 minutes in 400ms steps (< ROUTE_CHECK_HEAD_START_MS = 500ms so async loopback
          // descriptor fetches settle before head-start expires): whenever connected on loopback, drop it.
          let relayConnectedSteps = 0;
          for (let step = 0; step < 1_500; step += 1) {
            yield* TestClock.adjust("400 millis");
            const s = yield* state.currentState(box.environmentId);
            const p = yield* state.currentPrepared(box.environmentId);
            if (s?.phase === "connected" && p?.target._tag === "RelayConnectionTarget") {
              relayConnectedSteps += 1;
            }
            if (s?.phase === "connected" && p?.httpBaseUrl.includes(localOrigin)) {
              const openLocal = host.sockets.filter(
                (sock) =>
                  sock.origin.replace(/^ws/, "http") === localOrigin &&
                  sock.readyState === FakeWebSocket.OPEN,
              );
              if (openLocal.length > 0) {
                host.dropSockets({ origin: localOrigin, code: 1006, reason: "flaky-local" });
                localDropsIn10m += 1;
              }
            }
          }
          // Guard against "fixing" flapping by never attempting loopback or by staying offline:
          // the client must upgrade to loopback at least once, drop it, and then stay stably on Relay.
          expect(localDropsIn10m).toBeGreaterThanOrEqual(1);
          expect(relayConnectedSteps).toBeGreaterThanOrEqual(1_400);
        }),
    ),
  );

  return localDropsIn10m;
});

const measureRefusedLocalProbesIn30m = Effect.fn("routingBenchmark.refusedLocal30m")(function* () {
  const localOrigin = "http://127.0.0.1:30172";
  const relayOrigin = "https://tunnel-refused.example.test";
  const box = Story.Host.define("bench-refused-30m", {
    label: "Refused loopback Box",
    httpBaseUrl: localOrigin,
    aliasOrigins: [relayOrigin],
  });

  let refusedLocalHttpRequests = 0;

  yield* Story.make({
    name: "bench-refused-local-30m",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do(
      "connect on Relay while loopback refuses ws-ticket with 401 and measure probes over 30m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          let ticketCount = 0;
          host.setHttpHandler("/api/auth/websocket-ticket/rpc", ({ url }) =>
            url.origin === localOrigin
              ? Effect.succeed(
                  Response.json(
                    {
                      _tag: "EnvironmentAuthInvalidError",
                      code: "auth_invalid",
                      reason: "invalid_credential",
                      credentialFailureReason: "session_revoked",
                      traceId: "trace-refused-bench",
                    },
                    { status: 401 },
                  ),
                )
              : Effect.succeed(
                  Response.json({
                    ticket: `relay-ticket-${++ticketCount}`,
                    expiresAt: "2099-01-01T00:00:00.000Z",
                  }),
                ),
          );
          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: localOrigin,
            connectionId: "bearer:local-refused",
          }).run(state);
          yield* Story.Client.registerRelay(box).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          expect((yield* state.currentPrepared(box.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );

          const countLocalHttp = () =>
            host.httpRequests.filter((r) => new URL(r.url).origin === localOrigin).length;
          const before = countLocalHttp();
          for (let m = 0; m < 30; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          refusedLocalHttpRequests = countLocalHttp() - before;
        }),
    ),
  );

  return refusedLocalHttpRequests;
});

const measureSilentDirectProbesIn30m = Effect.fn("routingBenchmark.silentDirect30m")(function* () {
  const localOrigin = "http://127.0.0.1:30173";
  const tailnetOrigin = "https://tail-73.tail1234.ts.net";
  const relayOrigin = "https://tunnel-silent.example.test";
  const box = Story.Host.define("bench-silent-30m", {
    label: "Silent Direct Box",
    httpBaseUrl: localOrigin,
    aliasOrigins: [tailnetOrigin, relayOrigin],
  });

  let silentDirectProbes = 0;

  yield* Story.make({
    name: "bench-silent-direct-30m",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.do(
      "connect on Relay while loopback + Tailnet are silent and measure probes over 30m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          host.endpointBehavior(localOrigin).httpSilent = true;
          host.endpointBehavior(localOrigin).socketSilent = true;
          host.endpointBehavior(tailnetOrigin).httpSilent = true;
          host.endpointBehavior(tailnetOrigin).socketSilent = true;

          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: localOrigin,
            connectionId: "bearer:local-silent",
          }).run(state);
          yield* Story.Client.registerBearer(box, {
            httpBaseUrl: tailnetOrigin,
            connectionId: "bearer:tail-silent",
          }).run(state);
          yield* Story.Client.registerRelay(box).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          // Drain initial 2.5s route-check fibers before starting the 30-minute steady-state count.
          yield* TestClock.adjust("3 seconds");

          const countDirectHttp = () =>
            host.httpRequests.filter((r) => {
              const o = new URL(r.url).origin;
              return o === localOrigin || o === tailnetOrigin;
            }).length;
          const before = countDirectHttp();
          for (let m = 0; m < 30; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          silentDirectProbes = countDirectHttp() - before;
        }),
    ),
  );

  return silentDirectProbes;
});

const measureRelayRefusedDeadDirectAttempt = Effect.fn("routingBenchmark.relayRefusedDeadDirect")(
  function* () {
    const localOrigin = "http://127.0.0.1:30174";
    const tailnetOrigin = "https://tail-74.tail1234.ts.net";
    const relayOrigin = "https://tunnel-refused-dead.example.test";
    const box = Story.Host.define("bench-relay-refused-dead", {
      label: "Relay Refused Dead Direct",
      httpBaseUrl: localOrigin,
      aliasOrigins: [tailnetOrigin, relayOrigin],
    });

    let attemptMs = 0;
    let directHttpProbes = 0;

    yield* Story.make({
      name: "bench-relay-refused-dead-direct",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
      Story.Auth.setRelay(box, { connectFault: { kind: "tunnel_not_enabled" } }),
      Story.do(
        "measure single attempt duration and probes when loopback+Tailnet silent and Relay refuses",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            host.endpointBehavior(localOrigin).httpSilent = true;
            host.endpointBehavior(localOrigin).socketSilent = true;
            host.endpointBehavior(tailnetOrigin).httpSilent = true;
            host.endpointBehavior(tailnetOrigin).socketSilent = true;

            yield* Story.Client.registerBearer(box, {
              httpBaseUrl: localOrigin,
              connectionId: "bearer:local-rr",
            }).run(state);
            yield* Story.Client.registerBearer(box, {
              httpBaseUrl: tailnetOrigin,
              connectionId: "bearer:tail-rr",
            }).run(state);
            yield* Story.Client.registerRelay(box).run(state);

            attemptMs = yield* measureTimeUntil(
              state.awaitState(box.environmentId, (s) => s.phase === "backoff").pipe(Effect.asVoid),
              100,
              250,
            );
            directHttpProbes = host.httpRequests.filter((r) => {
              const o = new URL(r.url).origin;
              return o === localOrigin || o === tailnetOrigin;
            }).length;
          }),
      ),
    );

    return { attemptMs, directHttpProbes };
  },
);

const measureMobileLongResumeDeadSocket = Effect.fn("routingBenchmark.mobileLongResume")(
  function* () {
    const localOrigin = "http://127.0.0.1:30175";
    const box = Story.Host.define("bench-mobile-resume", {
      label: "Mobile Resume Box",
      httpBaseUrl: localOrigin,
    });

    let resumeMs = 0;
    let openSocketsAfter = 0;

    yield* Story.make({ name: "bench-mobile-long-resume", hosts: [box] })(
      Story.Client.registerBearer(box, { httpBaseUrl: localOrigin }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do(
        "kill live socket silently, fire application-active-long, measure recovery ms + socket disposal",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            // Simulate OS killing the suspended socket silently while the host itself is reachable.
            host.setProbeBehavior({ mode: "silent" });
            host.endpointBehavior(localOrigin).suppressPong = true;
            yield* state.platform.emitWakeup("application-active-long");
            resumeMs = yield* measureTimeUntil(
              state
                .awaitState(box.environmentId, (s) => s.phase === "connected" && s.generation >= 2)
                .pipe(Effect.asVoid),
              50,
              100,
            );
            yield* TestClock.adjust("500 millis");
            openSocketsAfter = countOpenSockets(host.sockets);
          }),
      ),
    );

    return { resumeMs, openSocketsAfter };
  },
);

const measureDisposalHygiene = Effect.fn("routingBenchmark.disposalHygiene")(function* () {
  const localOrigin = "http://127.0.0.1:30176";
  const relayOrigin = "https://tunnel-dispose.example.test";
  const box = Story.Host.define("bench-dispose", {
    label: "Disposal Hygiene Box",
    httpBaseUrl: localOrigin,
    aliasOrigins: [relayOrigin],
  });

  let openSocketsAfterDisable = 0;
  let idleRequestsIn5m = 0;

  yield* Story.make({
    name: "bench-disposal-hygiene",
    initialCloudAccount: { accountId: "account-1" },
    hosts: [box],
  })(
    Story.Relay.linkHost(box, { httpBaseUrl: relayOrigin }),
    Story.Client.registerBearer(box, {
      httpBaseUrl: localOrigin,
      connectionId: "bearer:local-disp",
    }),
    Story.Client.registerRelay(box),
    Story.Client.awaitConnected(box, { minGeneration: 1 }),
    Story.do(
      "toggle enable/disable 3x, disable permanently, verify 0 sockets and 0 idle requests over 5m",
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          for (let i = 0; i < 3; i += 1) {
            yield* state.registry().setEnabled(box.environmentId, false);
            yield* state.awaitState(box.environmentId, (s) => s.phase === "available");
            yield* state.registry().setEnabled(box.environmentId, true);
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");
          }
          yield* state.registry().setEnabled(box.environmentId, false);
          yield* state.awaitState(box.environmentId, (s) => s.phase === "available");
          yield* TestClock.adjust("1 second");

          openSocketsAfterDisable = countOpenSockets(host.sockets);
          const httpBefore = host.httpRequests.length;
          const socketsBefore = host.sockets.length;
          const relayBefore = state.relay.connectCalls.length;
          for (let m = 0; m < 5; m += 1) {
            yield* TestClock.adjust("1 minute");
          }
          idleRequestsIn5m =
            host.httpRequests.length -
            httpBefore +
            (host.sockets.length - socketsBefore) +
            (state.relay.connectCalls.length - relayBefore);
        }),
    ),
  );

  return { openSocketsAfterDisable, idleRequestsIn5m };
});

const measureColdStartRouteMemory = Effect.fn("routingBenchmark.coldStartRouteMemory")(
  function* () {
    const officeWorkLocal = "http://127.0.0.1:31050";
    const officeRelayOrigin = "https://tunnel-coldstart-office.example.test";
    const dualWorkLocal = "http://127.0.0.1:31051";
    const dualHomeLocal = "http://127.0.0.1:30151";
    const dualRelayOrigin = "https://tunnel-coldstart-dual.example.test";
    const officeBox = Story.Host.define("bench-coldstart-office", {
      label: "Office Box",
      httpBaseUrl: officeWorkLocal,
      aliasOrigins: [officeRelayOrigin],
    });
    const dualLocalBox = Story.Host.define("bench-coldstart-dual-local", {
      label: "Dual loopback Box",
      httpBaseUrl: dualWorkLocal,
      aliasOrigins: [dualHomeLocal, dualRelayOrigin],
    });

    let rememberedReloadMs = 0;
    let dualLocalColdStartMs = 0;

    yield* Story.make({
      name: "bench-cold-start-route-memory",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [officeBox, dualLocalBox],
    })(
      Story.Relay.linkHost(officeBox, { httpBaseUrl: officeRelayOrigin }),
      Story.Relay.linkHost(dualLocalBox, { httpBaseUrl: dualRelayOrigin }),
      Story.do("connect at home over Relay, reload app, and verify 0ms cold-start skip", (state) =>
        Effect.gen(function* () {
          const officeHost = state.host(officeBox);
          officeHost.endpointBehavior(officeWorkLocal).httpSilent = true;
          officeHost.endpointBehavior(officeWorkLocal).socketSilent = true;

          // First session at home: pays the 500ms work-network head start once, lands on Relay.
          yield* Story.Client.registerBearer(officeBox, {
            httpBaseUrl: officeWorkLocal,
            connectionId: "bearer:work-local",
          }).run(state);
          yield* Story.Client.registerRelay(officeBox).run(state);
          yield* TestClock.adjust("600 millis");
          yield* state.awaitState(officeBox.environmentId, (s) => s.phase === "connected");
          expect((yield* state.currentPrepared(officeBox.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );
          yield* state.storage.awaitLastConnectedRoute(officeBox.environmentId, "relay");

          // Simulate reopening the phone app at home: must skip the 500ms dead work-loopback wait.
          yield* state.restart();
          rememberedReloadMs = yield* measureTimeUntil(
            state
              .awaitState(officeBox.environmentId, (s) => s.phase === "connected")
              .pipe(Effect.asVoid),
            25,
            80,
          );
          expect((yield* state.currentPrepared(officeBox.environmentId))?.target._tag).toBe(
            "RelayConnectionTarget",
          );

          // Arrive back at the office: background check after cold-start upgrades back to work-loopback
          // and remembers it for subsequent office opens.
          officeHost.endpointBehavior(officeWorkLocal).httpSilent = false;
          officeHost.endpointBehavior(officeWorkLocal).socketSilent = false;
          yield* state.restart();
          yield* state.awaitState(officeBox.environmentId, (s) => s.phase === "connected");
          yield* TestClock.adjust("200 millis");
          yield* state.awaitState(
            officeBox.environmentId,
            (s) => s.phase === "connected" && s.generation >= 2,
          );
          expect((yield* state.currentPrepared(officeBox.environmentId))?.httpBaseUrl).toContain(
            officeWorkLocal,
          );
          yield* state.storage.awaitLastConnectedRoute(
            officeBox.environmentId,
            "bearer:work-local",
          );
        }),
      ),
      Story.do(
        "cold-start dual-local box ([work-loopback silent, home-loopback fast]) races same tier in <100ms",
        (state) =>
          Effect.gen(function* () {
            const dualHost = state.host(dualLocalBox);
            dualHost.endpointBehavior(dualWorkLocal).httpSilent = true;
            dualHost.endpointBehavior(dualWorkLocal).socketSilent = true;

            // Register home loopback before work loopback: upsertRoute inserts newer same-kind routes ahead
            // of earlier ones, placing the silent work loopback at index 0 ahead of the fast home loopback.
            yield* Story.Client.registerBearer(dualLocalBox, {
              httpBaseUrl: dualHomeLocal,
              connectionId: "bearer:dual-home-local",
            }).run(state);
            yield* Story.Client.registerBearer(dualLocalBox, {
              httpBaseUrl: dualWorkLocal,
              connectionId: "bearer:dual-work-local",
            }).run(state);
            yield* Story.Client.registerRelay(dualLocalBox).run(state);
            expect(state.storage.targetsByEnv.get(dualLocalBox.environmentId)?.[0]).toMatchObject({
              _tag: "BearerConnectionTarget",
              connectionId: "bearer:dual-work-local",
            });
            // Clear any remembered route so this measures a true first-time dual-local cold start.
            state.storage.lastConnectedRoutes.delete(dualLocalBox.environmentId);
            yield* state.restart();

            dualLocalColdStartMs = yield* measureTimeUntil(
              state
                .awaitState(dualLocalBox.environmentId, (s) => s.phase === "connected")
                .pipe(Effect.asVoid),
              25,
              80,
            );
            expect(
              (yield* state.currentPrepared(dualLocalBox.environmentId))?.httpBaseUrl,
            ).toContain(dualHomeLocal);
          }),
      ),
    );

    return { rememberedReloadMs, dualLocalColdStartMs };
  },
);

const measureReconnectPastSilentLocal = Effect.fn("routingBenchmark.reconnectPastSilentLocal")(
  function* () {
    const silentOrigin = "http://127.0.0.1:30177";
    const tailnetOrigin = "https://tail-77.tail1234.ts.net";
    const box = Story.Host.define("bench-silent-local", {
      label: "Firewalled Box",
      httpBaseUrl: silentOrigin,
      aliasOrigins: [tailnetOrigin],
    });

    let silentLocalMs = 0;

    yield* Story.make({ name: "bench-reconnect-past-silent-local", hosts: [box] })(
      Story.Client.registerBearer(box, {
        httpBaseUrl: silentOrigin,
        connectionId: "bearer:local-60",
      }),
      Story.Client.registerBearer(box, {
        httpBaseUrl: tailnetOrigin,
        connectionId: "bearer:tailnet-60",
      }),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do(
        "keep a loopback just behind the tailnet, then reconnect once it is silent",
        (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            const local = host.endpointBehavior(silentOrigin);
            const reconnect = Effect.fnUntraced(function* (generation: number) {
              // An older session is stable, so losing it does not cool its route down.
              yield* TestClock.adjust("31 seconds");
              for (const socket of host.sockets) {
                if (socket.readyState === FakeWebSocket.OPEN) socket.close(1012);
              }
              yield* state.platform.emitWakeup("application-active-long");
              return yield* measureTimeUntil(
                state
                  .awaitState(
                    box.environmentId,
                    (s) => s.phase === "connected" && s.generation >= generation,
                  )
                  .pipe(Effect.asVoid),
                10,
                200,
              );
            });
            host.endpointBehavior(tailnetOrigin).httpDelay = "100 millis";
            local.httpDelay = "160 millis";
            yield* reconnect(2);
            expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
              silentOrigin,
            );

            local.httpSilent = true;
            silentLocalMs = yield* reconnect(3);
            expect((yield* state.currentPrepared(box.environmentId))?.httpBaseUrl).toContain(
              tailnetOrigin,
            );
          }),
      ),
    );

    return silentLocalMs;
  },
);

describe("client multi-route failover, anti-flapping & connection hygiene benchmark", () => {
  it.effect("measures routing failover, anti-flapping, resume, and disposal ceilings", () =>
    Effect.gen(function* () {
      const tier3 = yield* measureThreeTierFailover();
      const flappingDrops = yield* measureFlappingLocalOver10m();
      const refusedLocalHttp = yield* measureRefusedLocalProbesIn30m();
      const silentDirectProbes = yield* measureSilentDirectProbesIn30m();
      const relayRefused = yield* measureRelayRefusedDeadDirectAttempt();
      const mobileResume = yield* measureMobileLongResumeDeadSocket();
      const coldStart = yield* measureColdStartRouteMemory();
      const silentLocalMs = yield* measureReconnectPastSilentLocal();
      const disposal = yield* measureDisposalHygiene();

      const metrics: ReadonlyArray<RoutingBenchmarkMetric> = [
        {
          id: "failover-local-to-tailnet-ms",
          label: "loopback -> Tailnet failover time on blackhole + network-changed",
          unit: "ms",
          observed: tier3.localToTailnetMs,
          ceiling: ROUTING_CEILINGS["failover-local-to-tailnet-ms"],
        },
        {
          id: "failover-tailnet-to-relay-ms",
          label: "Tailnet -> Relay failover time on blackhole + network-changed",
          unit: "ms",
          observed: tier3.tailnetToRelayMs,
          ceiling: ROUTING_CEILINGS["failover-tailnet-to-relay-ms"],
        },
        {
          id: "failover-open-sockets",
          label: "Max open sockets after 3-tier failover",
          unit: "count",
          observed: tier3.maxOpenSockets,
          ceiling: ROUTING_CEILINGS["failover-open-sockets"],
        },
        {
          id: "flapping-local-drops-in-10m",
          label: "Flapping loopback connect/drop cycles over 10m (with healthy Relay)",
          unit: "count",
          observed: flappingDrops,
          ceiling: ROUTING_CEILINGS["flapping-local-drops-in-10m"],
        },
        {
          id: "refused-local-http-requests-in-30m",
          label: "HTTP requests sent to 401-refused loopback over 30m Relay session",
          unit: "count",
          observed: refusedLocalHttp,
          ceiling: ROUTING_CEILINGS["refused-local-http-requests-in-30m"],
        },
        {
          id: "silent-local-tailnet-http-probes-in-30m",
          label: "HTTP probes sent to silent loopback + Tailnet over 30m Relay session",
          unit: "count",
          observed: silentDirectProbes,
          ceiling: ROUTING_CEILINGS["silent-local-tailnet-http-probes-in-30m"],
        },
        {
          id: "relay-refused-dead-direct-attempt-ms",
          label: "Outage attempt duration (silent loopback+Tailnet, Relay refused)",
          unit: "ms",
          observed: relayRefused.attemptMs,
          ceiling: ROUTING_CEILINGS["relay-refused-dead-direct-attempt-ms"],
        },
        {
          id: "relay-refused-dead-direct-http-probes",
          label: "Direct HTTP probes per attempt (silent loopback+Tailnet, Relay refused)",
          unit: "count",
          observed: relayRefused.directHttpProbes,
          ceiling: ROUTING_CEILINGS["relay-refused-dead-direct-http-probes"],
        },
        {
          id: "mobile-long-resume-dead-socket-ms",
          label: "Mobile long-resume recovery time against silently dead socket",
          unit: "ms",
          observed: mobileResume.resumeMs,
          ceiling: ROUTING_CEILINGS["mobile-long-resume-dead-socket-ms"],
        },
        {
          id: "mobile-long-resume-open-sockets",
          label: "Open sockets remaining after mobile long-resume replacement",
          unit: "count",
          observed: mobileResume.openSocketsAfter,
          ceiling: ROUTING_CEILINGS["mobile-long-resume-open-sockets"],
        },
        {
          id: "cold-start-remembered-route-ms",
          label: "Cold-start connect latency at home with remembered Relay (dead work loopback)",
          unit: "ms",
          observed: coldStart.rememberedReloadMs,
          ceiling: ROUTING_CEILINGS["cold-start-remembered-route-ms"],
        },
        {
          id: "cold-start-dual-local-same-tier-ms",
          label: "First cold-start connect latency with [silent work loopback, fast home loopback]",
          unit: "ms",
          observed: coldStart.dualLocalColdStartMs,
          ceiling: ROUTING_CEILINGS["cold-start-dual-local-same-tier-ms"],
        },
        {
          id: "reconnect-silent-local-answering-tailnet-ms",
          label: "Reconnect latency with [silent loopback, tailnet answering in 100 ms]",
          unit: "ms",
          observed: silentLocalMs,
          ceiling: ROUTING_CEILINGS["reconnect-silent-local-answering-tailnet-ms"],
        },
        {
          id: "disposal-open-sockets-after-disable",
          label: "Open sockets remaining after 3x toggle + disable",
          unit: "count",
          observed: disposal.openSocketsAfterDisable,
          ceiling: ROUTING_CEILINGS["disposal-open-sockets-after-disable"],
        },
        {
          id: "disposal-idle-requests-in-5m",
          label: "HTTP/WS/Relay requests sent over 5m while disabled",
          unit: "count",
          observed: disposal.idleRequestsIn5m,
          ceiling: ROUTING_CEILINGS["disposal-idle-requests-in-5m"],
        },
      ];

      process.stdout.write(`${renderMarkdownReport(metrics)}\n`);

      const violations = metrics
        .filter((m) => m.observed > m.ceiling)
        .map(
          (m) =>
            `${m.id}: observed ${formatValue(m.observed, m.unit)} > ceiling ${formatValue(m.ceiling, m.unit)}`,
        );
      expect(violations).toEqual([]);
    }),
  );
});
