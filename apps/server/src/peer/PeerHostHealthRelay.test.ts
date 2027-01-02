import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Ref from "effect/Ref";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { makeSnapshot } from "../hostHealth/HostHealth.testkit.ts";
import * as HostHealthService from "../hostHealth/HostHealthService.ts";
import { layerJobs } from "../localJobs/LocalJobRunner.testkit.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as LinkHostHealthHttp from "./linkHostHealthHttp.ts";
import * as PeerHostHealthRelay from "./PeerHostHealthRelay.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkHostHealth: true,
  hostCheck: true,
  localJobs: true,
});

/** B, whose own health service answers with a fixed sample and history. */
const serveBox = (
  descriptor = box,
  getShellSnapshot: ThreadManagementService.ThreadManagementService["Service"]["getShellSnapshot"] = () =>
    Effect.succeed({
      schemaVersion: 1,
      snapshotSequence: 0,
      threads: [],
      archivedThreads: [],
    }),
) =>
  servePeer(descriptor, Layer.empty, LinkHostHealthHttp.layer).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerJobs,
        Layer.mock(ThreadManagementService.ThreadManagementService)({ getShellSnapshot }),
        Layer.mock(HostHealthService.HostHealthService)({
          check: Effect.succeed({ doctor: { state: "unknown-version" }, journal: "read" }),
          latest: Effect.succeed(makeSnapshot(1_000, { cpu: 42, temp: 61 })),
          readHistory: ({ range }) =>
            Effect.succeed({
              range,
              incidents: [{ kind: "cgroup-oom", at: 1000 }],
              resolutionSeconds: 120,
              points: [
                {
                  timestamp: 1_000,
                  cpuPercent: 42,
                  load1m: 1,
                  memoryUsedBytes: 500,
                  memoryTotalBytes: 1000,
                  swapUsedBytes: 0,
                  diskReadBytesPerSec: null,
                  diskWriteBytesPerSec: null,
                  netRxBytesPerSec: 10,
                  netTxBytesPerSec: 20,
                  maxTempCelsius: 61,
                },
              ],
            }),
        }),
      ),
    ),
  );

/** A, holding the link and reading B's health for its own clients. */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const relay = yield* PeerHostHealthRelay.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    relay: Context.get(relay, PeerHostHealthRelay.PeerHostHealthRelay),
  };
});

it.effect("reads a linked machine's health and history over the link, at any access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "read-only");

      expect(
        (yield* a.relay.localJobs({ environmentId: box.environmentId })).maxConcurrentJobs,
      ).toBe(1);
      const snapshot = yield* a.relay.snapshot({ environmentId: box.environmentId });
      expect(snapshot.cpu.utilizationPercent).toBe(42);
      expect(snapshot.workingAgents).toBe(0);
      expect(snapshot.sensors.map((sensor) => sensor.value)).toEqual([61]);

      const history = yield* a.relay.history({ environmentId: box.environmentId, range: "24h" });
      expect(history).toMatchObject({ range: "24h", resolutionSeconds: 120 });
      expect(history.incidents).toEqual([{ kind: "cgroup-oom", at: 1000 }]);
      expect((yield* a.relay.check({ environmentId: box.environmentId })).doctor.state).toBe(
        "unknown-version",
      );
      expect(history.points.map((point) => point.cpuPercent)).toEqual([42]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not reuse a healthy reading while the peer is asleep", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const target = { environmentId: box.environmentId };
      yield* a.relay.snapshot(target);
      yield* Ref.set(b.asleep, true);
      const pending = yield* a.relay.snapshot(target).pipe(Effect.flip, Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(PeerLinks.probeTimeout(b.url));
      expect((yield* Fiber.join(pending)).reason).toBe("unreachable");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("says a linked machine is too old instead of asking it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(descriptorOf("environment-box", "Box"));
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);

      const failure = yield* a.relay
        .snapshot({ environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure).toMatchObject({ reason: "incompatible", label: "Box" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps telemetry working on a peer that predates explicit checks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox(
        descriptorOf("environment-box", "Box", { linkHostHealth: true }),
        // The answer then has no agent count, like an older peer's.
        () =>
          Effect.fail(
            new OrchestratorProjectionError({ threadId: ThreadId.make("shell"), cause: "" }),
          ),
      );
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b);
      const target = { environmentId: box.environmentId };
      expect((yield* a.relay.check(target).pipe(Effect.flip)).reason).toBe("incompatible");
      const snapshot = yield* a.relay.snapshot(target);
      expect(snapshot.cpu.utilizationPercent).toBe(42);
      expect(snapshot).not.toHaveProperty("workingAgents");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a machine this environment is not linked to", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeLaptop;
      const failure = yield* a.relay
        .history({ environmentId: box.environmentId, range: "1h" })
        .pipe(Effect.flip);
      expect(failure.reason).toBe("unknown_link");
      expect(
        (yield* a.relay.check({ environmentId: box.environmentId }).pipe(Effect.flip)).reason,
      ).toBe("unknown_link");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
