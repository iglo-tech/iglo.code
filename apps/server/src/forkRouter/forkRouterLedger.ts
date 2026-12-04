import { AgentRoleName, ForkRouterRouting, MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type { ForkRouterLedgerEntry } from "./ForkRouter.ts";

const LedgerEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("routed"),
    at: Schema.String,
    messageId: MessageId,
    threadId: ThreadId,
    role: Schema.NullOr(AgentRoleName),
    routing: ForkRouterRouting,
    createdThread: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("moved"),
    at: Schema.String,
    sourceThreadId: ThreadId,
    sourceMessageId: MessageId,
    targetThreadId: ThreadId,
    targetMessageId: MessageId,
    role: Schema.NullOr(AgentRoleName),
    createdThread: Schema.Boolean,
  }),
]);
const LedgerLine = Schema.fromJsonString(LedgerEntry);
const decodeLedgerLine = Schema.decodeUnknownOption(LedgerLine);
const encodeLedgerLine = Schema.encodeEffect(LedgerLine);

/**
 * The router's append-only JSONL ledger. The server is its only writer, so it is read once and
 * then kept in memory; loading, appending, and updating that copy share one lock.
 */
export const makeLedger = Effect.fn("ForkRouterLedger.make")(function* (filePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cache = yield* Ref.make<ReadonlyArray<ForkRouterLedgerEntry> | null>(null);
  const lock = yield* Semaphore.make(1);

  const loadUnlocked = Effect.gen(function* () {
    const cached = yield* Ref.get(cache);
    if (cached !== null) return cached;
    const text = yield* fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
    // A torn last line from a crash is skipped, not fatal.
    const entries = text
      .split("\n")
      .flatMap((line) =>
        line.trim() === "" ? [] : Option.toArray(decodeLedgerLine(line)),
      ) as ReadonlyArray<ForkRouterLedgerEntry>;
    yield* Ref.set(cache, entries);
    return entries;
  });

  const read = lock.withPermits(1)(loadUnlocked);

  const append = (entry: ForkRouterLedgerEntry) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        yield* loadUnlocked;
        yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
        const line = yield* encodeLedgerLine(entry);
        yield* fileSystem.writeFileString(filePath, `${line}\n`, { flag: "a" });
        yield* Ref.update(cache, (current) => [...(current ?? []), entry]);
      }),
    );

  return { read, append };
});
