import type {
  HostCheckResult,
  HostHealthHistory,
  HostHealthHistoryInput,
  HostHealthSnapshot,
} from "@t3tools/contracts/hostHealth";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { subscribeBeforeSnapshotWithoutMutex } from "../utils/subscribeBeforeSnapshot.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as HostCheck from "./HostCheck.ts";
import * as HostIncidents from "./HostIncidents.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as HostHealthCollector from "./HostHealthCollector.ts";
import * as HostHealthStore from "./HostHealthStore.ts";

const DEFAULT_SAMPLE_INTERVAL = Duration.seconds(10);
const DEFAULT_PRUNE_INTERVAL = Duration.minutes(10);

export interface HostHealthServiceOptions {
  readonly sampleInterval?: Duration.Duration;
  readonly pruneInterval?: Duration.Duration;
}

/**
 * This machine's health, sampled on a fixed cadence whether or not anyone watches, so the
 * history covers the time nobody had the page open.
 */
export class HostHealthService extends Context.Service<
  HostHealthService,
  {
    readonly check: Effect.Effect<HostCheckResult>;
    readonly latest: Effect.Effect<HostHealthSnapshot>;
    /** The latest sample, then every new one. */
    readonly subscribe: Effect.Effect<
      {
        readonly latest: HostHealthSnapshot;
        readonly changes: Stream.Stream<HostHealthSnapshot>;
      },
      never,
      Scope.Scope
    >;
    readonly readHistory: (input: HostHealthHistoryInput) => Effect.Effect<HostHealthHistory>;
  }
>()("t3/hostHealth/HostHealthService") {}

const make = Effect.fn("HostHealthService.make")(function* (
  options: HostHealthServiceOptions = {},
) {
  const check = yield* HostCheck.make();
  const incidents = Option.getOrUndefined(yield* Effect.serviceOption(HostIncidents.HostIncidents));
  const collector = yield* HostHealthCollector.HostHealthCollector;
  const store = yield* HostHealthStore.HostHealthStore;
  const latestRef = yield* Ref.make<Option.Option<HostHealthSnapshot>>(Option.none());
  const changes = yield* PubSub.sliding<HostHealthSnapshot>(8);

  const first = yield* Deferred.make<HostHealthSnapshot>();
  const sample = Effect.gen(function* () {
    const [snapshot] = yield* Effect.all(
      [collector.collect, incidents?.sample.pipe(Effect.timeoutOption("1 second")) ?? Effect.void],
      { concurrency: 2 },
    );
    yield* Ref.set(latestRef, Option.some(snapshot));
    yield* Deferred.succeed(first, snapshot);
    yield* store
      .record(snapshot)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not save a host health sample.").pipe(
            Effect.annotateLogs({ operation: error.operation, cause: String(error.cause) }),
          ),
        ),
      );
    yield* PubSub.publish(changes, snapshot);
    return snapshot;
  });

  yield* sample.pipe(
    Effect.repeat(Schedule.spaced(options.sampleInterval ?? DEFAULT_SAMPLE_INTERVAL)),
    Effect.forkScoped,
  );

  yield* Clock.currentTimeMillis.pipe(
    Effect.flatMap(store.prune),
    Effect.catch((error) =>
      Effect.logWarning("Could not prune host health history.").pipe(
        Effect.annotateLogs({ operation: error.operation, cause: String(error.cause) }),
      ),
    ),
    Effect.repeat(Schedule.spaced(options.pruneInterval ?? DEFAULT_PRUNE_INTERVAL)),
    Effect.forkScoped,
  );

  const latest = Ref.get(latestRef).pipe(
    Effect.flatMap(Option.match({ onNone: () => Deferred.await(first), onSome: Effect.succeed })),
  );

  // A sample that lands twice is harmless here, so no ordering lock is needed.
  const subscribe = subscribeBeforeSnapshotWithoutMutex(changes, latest);

  const readHistory = Effect.fn("HostHealthService.readHistory")(function* (
    input: HostHealthHistoryInput,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const history = yield* store.readHistory(input.range, nowMs).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not read host health history.").pipe(
          Effect.annotateLogs({ operation: error.operation, cause: String(error.cause) }),
          Effect.as({
            range: input.range,
            resolutionSeconds: HostHealthStore.RANGE_QUERY_CONFIG[input.range].resolutionSeconds,
            points: [],
          }),
        ),
      ),
    );
    const entries = yield* store
      .readIncidents(input.range, nowMs)
      .pipe(Effect.orElseSucceed(() => undefined));
    const limits = incidents ? yield* incidents.limits : {};
    return { ...history, ...limits, ...(entries === undefined ? {} : { incidents: entries }) };
  });

  return HostHealthService.of({ check, latest, subscribe, readHistory });
});

export const layer = Layer.effect(HostHealthService, make());

export const layerLive = layer.pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provide(HostHealthCollector.layer.pipe(Layer.provide(ResourceMonitorBinary.layer))),
  Layer.provide(HostHealthStore.layerConfig),
);
