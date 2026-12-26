import {
  HOST_INCIDENT_LIMIT,
  type HostIncident,
  type HostHealthHistory,
} from "@t3tools/contracts/hostHealth";
import type { OrchestrationV2StoredEvent } from "@t3tools/contracts/orchestrationV2";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";

import * as HostHealthStore from "./HostHealthStore.ts";

type Entry = { key: string; incident: HostIncident };
type Limits = Pick<HostHealthHistory, "memoryMaxBytes" | "tasksMax">;

export function visibleHistory(
  history: HostHealthHistory,
  canReadThreads: boolean,
): HostHealthHistory {
  if (canReadThreads || !history.incidents) return history;
  return {
    ...history,
    incidents: history.incidents.map(({ threadId: _thread, ...incident }) => incident),
  };
}

export function runIncident({ event }: OrchestrationV2StoredEvent): Entry | undefined {
  if (event.type === "run.updated") {
    const run = event.payload;
    if (
      run.status === "interrupted" &&
      run.completedAt !== null &&
      run.threadId === event.threadId &&
      (event.runId == null || event.runId === run.id)
    ) {
      return {
        key: "interrupted-" + run.id,
        incident: {
          kind: "interrupted",
          at: DateTime.toEpochMillis(run.completedAt),
          threadId: run.threadId,
        },
      };
    }
  }
  if (event.type === "turn-item.updated") {
    const item = event.payload;
    if (
      item.type === "error" &&
      item.status === "failed" &&
      item.failure?.code === "oom_kill" &&
      item.runId !== null &&
      item.threadId === event.threadId &&
      item.runId === event.runId &&
      item.completedAt !== null
    ) {
      return {
        key: "agent-oom-" + JSON.stringify([item.threadId, item.runId, item.id]),
        incident: {
          kind: "agent-oom",
          at: DateTime.toEpochMillis(item.completedAt),
          threadId: item.threadId,
        },
      };
    }
  }
  return undefined;
}

export class HostIncidents extends Context.Service<
  HostIncidents,
  {
    readonly observe: (events: ReadonlyArray<OrchestrationV2StoredEvent>) => void;
    readonly limits: Effect.Effect<Limits>;
  }
>()("t3/hostHealth/HostIncidents") {}

function count(text: string) {
  const n = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(n) ? n : undefined;
}

const make = Effect.gen(function* () {
  const store = yield* HostHealthStore.HostHealthStore;
  const scope = yield* AgentScope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Publication holds the orchestration lane. Never wait for the metrics database there.
  const queue = yield* Queue.sliding<Entry>(HOST_INCIDENT_LIMIT);
  yield* Queue.take(queue).pipe(
    Effect.flatMap((entry) => store.recordIncidents([entry])),
    Effect.ignore,
    Effect.forever,
    Effect.forkScoped,
  );
  const observe = (events: ReadonlyArray<OrchestrationV2StoredEvent>) => {
    for (const stored of events) {
      const entry = runIncident(stored);
      if (entry) Queue.offerUnsafe(queue, entry);
    }
  };

  let limits: Limits = {};
  let previous: { memory: number | undefined; tasks: number | undefined } | undefined;
  const read = (group: string, name: string) =>
    fs
      .readFileString(path.join("/sys/fs/cgroup", group, name))
      .pipe(Effect.orElseSucceed(() => ""));
  const sample = Effect.gen(function* () {
    const groups = yield* scope.controlGroups;
    if (!groups) {
      limits = {};
      previous = undefined;
      return;
    }
    const parent = path.dirname(groups.slice);
    const [max, tasks, events, pids] = yield* Effect.all(
      [
        read(groups.slice, "memory.max"),
        read(parent, "pids.max"),
        read(groups.slice, "memory.events.local"),
        read(parent, "pids.events.local"),
      ],
      { concurrency: 4 },
    );
    const memoryMaxBytes = count(max.trim());
    const tasksMax = count(tasks.trim());
    limits = {
      ...(memoryMaxBytes === undefined ? {} : { memoryMaxBytes }),
      ...(tasksMax === undefined ? {} : { tasksMax }),
    };
    const current = {
      memory: count(/^max (\d+)$/m.exec(events)?.[1] ?? ""),
      tasks: count(/^max (\d+)$/m.exec(pids)?.[1] ?? ""),
    };
    const at = yield* Clock.currentTimeMillis;
    for (const [counter, kind, limit] of [
      ["memory", "memory-limit", memoryMaxBytes],
      ["tasks", "task-limit", tasksMax],
    ] as const) {
      const before = previous?.[counter],
        after = current[counter];
      if (before !== undefined && after !== undefined && after > before && limit !== undefined) {
        Queue.offerUnsafe(queue, { key: kind + "-" + at, incident: { kind, at, limit } });
      }
    }
    previous = current;
  });
  yield* sample.pipe(Effect.repeat(Schedule.spaced("10 seconds")), Effect.forkScoped);
  return HostIncidents.of({ observe, limits: Effect.sync(() => limits) });
});

export const layer = Layer.effect(HostIncidents, make);
export const layerLive = layer.pipe(Layer.provide(HostHealthStore.layerConfig));
