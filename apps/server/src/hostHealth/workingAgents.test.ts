import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeDynamicToolItem,
  makeNode,
  makeRun,
  makeThread,
  makeTurnItem,
  nodeUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeSnapshot } from "./HostHealth.testkit.ts";
import { withWorkingAgents } from "./workingAgents.ts";

const layerStore = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(SqlitePersistence.layerMemory),
);

it.effect("counts each thread whose agent works now, subagents and every project included", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const count = withWorkingAgents(
      { getShellSnapshot: (options) => store.getShellSnapshot(options).pipe(Effect.orDie) },
      makeSnapshot(0),
    ).pipe(Effect.map((snapshot) => snapshot.workingAgents));
    const addThread = (name: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
      store.apply(
        threadCreatedEvent(`thread:${name}`, makeThread(ThreadId.make(name), now, overrides)),
      );
    const addRun = (name: string, overrides: Partial<OrchestrationV2Run>) => {
      const id = RunId.make(`run:${name}:${overrides.ordinal ?? 1}`);
      return store.apply(
        runEvent(`event:${id}`, "run.created", makeRun(ThreadId.make(name), id, now, overrides)),
      );
    };
    const childOf = (parent: string): Partial<OrchestrationV2AppThread> => ({
      lineage: {
        parentThreadId: ThreadId.make(parent),
        relationshipToParent: "subagent",
        rootThreadId: ThreadId.make(parent),
      },
    });

    yield* addThread("idle");
    for (const status of ["completed", "failed", "queued", "waiting"] as const) {
      yield* addThread(status);
      yield* addRun(status, { status });
    }
    yield* addThread("limited");
    yield* addRun("limited", {
      status: "starting",
      delegateQuotaResetAt: "2099-01-01T00:00:00.000Z",
    });
    yield* addThread("asks-user");
    yield* addRun("asks-user", { status: "running" });
    yield* store.apply(
      turnItemUpdatedEvent(
        "event:secret",
        makeTurnItem(ThreadId.make("asks-user"), TurnItemId.make("secret"), now, {
          type: "secret_request",
          status: "waiting",
          completedAt: null,
          runId: RunId.make("run:asks-user:1"),
          nodeId: NodeId.make("secret-node"),
          label: "Token",
          reason: "To sign in",
          secretStatus: "pending",
        }),
      ),
    );
    yield* addThread("waits-for-child");
    yield* addRun("waits-for-child", { status: "running" });
    yield* store.apply(
      turnItemUpdatedEvent(
        "event:wait",
        makeDynamicToolItem(ThreadId.make("waits-for-child"), TurnItemId.make("wait"), now, {
          status: "running",
          runId: RunId.make("run:waits-for-child:1"),
          toolName: "mcp__iglo-code__thread_wait",
        }),
      ),
    );
    assert.strictEqual(yield* count, 0);

    yield* addThread("running");
    yield* addRun("running", { status: "completed" });
    yield* addRun("running", { status: "running", ordinal: 2 });
    yield* addRun("running", { status: "queued", ordinal: 3 });
    assert.strictEqual(yield* count, 1);

    yield* addThread("delegated", childOf("waits-for-child"));
    yield* addRun("delegated", { status: "running" });
    assert.strictEqual(yield* count, 2);

    yield* addThread("native", { ...childOf("running"), creationSource: "provider" });
    yield* store.apply(
      nodeUpdatedEvent(
        "event:native",
        makeNode(ThreadId.make("native"), NodeId.make("native-root"), now, { kind: "root_turn" }),
      ),
    );
    assert.strictEqual(yield* count, 3);

    yield* addThread("archived", { archivedAt: now });
    yield* addRun("archived", { status: "running" });
    assert.strictEqual(yield* count, 4);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("leaves the count out when the threads cannot be read", () =>
  Effect.gen(function* () {
    const error = new OrchestratorProjectionError({ threadId: ThreadId.make("shell"), cause: "" });
    const snapshot = yield* withWorkingAgents(
      { getShellSnapshot: () => Effect.fail(error) },
      makeSnapshot(0),
    );
    assert.notProperty(snapshot, "workingAgents");
  }),
);
