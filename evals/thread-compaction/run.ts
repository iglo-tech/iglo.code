import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as NodeUtil from "node:util";
import { cases } from "./cases.ts";
import { grade } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "fixture" },
    case: { type: "string" },
    baseline: { type: "string" },
  },
});
if (!values.out)
  throw new Error(
    "Use --out <directory> [--model fixture|<captured replies JSON>] [--case <ids>] [--baseline <results.json>].",
  );
const repliesSchema = Schema.fromJsonString(
  Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        section: Schema.Literals(["goal", "decision", "attempt", "open", "next", "reference"]),
        text: Schema.String,
        sources: Schema.Array(Schema.String),
      }),
    ),
  ),
);
const decodeReplies = Schema.decodeUnknownEffect(repliesSchema);
const json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(json);
const encodeJson = Schema.encodeEffect(json);
const out = values.out;
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const replies =
      values.model === "fixture"
        ? undefined
        : yield* decodeReplies(yield* fs.readFileString(values.model));
    const fixtures = cases.filter(
      ({ id }) => values.case === undefined || values.case.split(",").includes(id),
    );
    if (fixtures.length === 0) throw new Error("No matching cases.");
    const rows = fixtures.map((fixture) => {
      if (replies !== undefined && !Array.isArray(replies[fixture.id])) {
        throw new Error(`Missing reply for ${fixture.id}.`);
      }
      return grade(fixture, replies?.[fixture.id]);
    });
    const baseline = values.baseline
      ? yield* decodeJson(yield* fs.readFileString(values.baseline))
      : undefined;
    const failing = rows
      .filter(({ checks }) => Object.values(checks).includes(false))
      .map(({ id }) => id);
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeJson(rows));
    yield* fs.writeFileString(
      path.join(out, "summary.json"),
      yield* encodeJson({ failing, baseline }),
    );
    if (failing.length) process.exitCode = 1;
  }).pipe(Effect.provide(NodeServices.layer)),
);
