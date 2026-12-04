import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AgentRoleName, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type { ForkRouterLedgerEntry } from "./ForkRouter.ts";
import { makeLedger } from "./forkRouterLedger.ts";

const entry = (index: number): ForkRouterLedgerEntry => ({
  kind: "routed",
  at: "2026-12-04T12:00:00.000Z",
  messageId: MessageId.make(`message-${index}`),
  threadId: ThreadId.make("thread-ci"),
  role: AgentRoleName.make("ops"),
  routing: { method: "classifier", classifier: "model", confidence: 0.9 },
  createdThread: false,
});

it.effect("keeps every concurrent append, in memory and on disk", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fork-router-ledger-" });
    const file = path.join(directory, "state", "ledger.jsonl");
    const ledger = yield* makeLedger(file);
    yield* Effect.forEach(
      Array.from({ length: 25 }, (_, index) => index),
      (index) => ledger.append(entry(index)),
      { concurrency: "unbounded" },
    );
    assert.lengthOf(yield* ledger.read, 25);
    const reopened = yield* makeLedger(file);
    const fromDisk = yield* reopened.read;
    assert.deepEqual(
      fromDisk.map((line) => (line.kind === "routed" ? line.messageId : null)).toSorted(),
      Array.from({ length: 25 }, (_, index) => MessageId.make(`message-${index}`)).toSorted(),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("skips a torn last line", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "fork-router-ledger-" });
    const file = path.join(directory, "ledger.jsonl");
    yield* fileSystem.writeFileString(file, `${JSON.stringify(entry(1))}\n{"kind":"rout`);
    assert.lengthOf(yield* (yield* makeLedger(file)).read, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
