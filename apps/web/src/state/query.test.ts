import { it as effectIt } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  environmentQueryDataAtom,
  formatEnvironmentQueryError,
  isEnvironmentQuerySchemaError,
} from "./query";

interface Metadata {
  readonly kind: "file" | "directory";
  readonly byteLength?: number;
}

const decodeLegacyKind = Schema.decodeUnknownEffect(Schema.Literals(["decision", "question"]));

describe("environmentQueryDataAtom", () => {
  it("holds through a refetch that brings the same data back, and passes a change on", () => {
    const loaded = AsyncResult.success<Metadata>(
      { kind: "file", byteLength: 12 },
      { timestamp: 1 },
    );
    const query = Atom.make<AsyncResult.AsyncResult<Metadata, Error>>(loaded);
    const data = environmentQueryDataAtom(query);
    expect(environmentQueryDataAtom(query)).toBe(data);

    const registry = AtomRegistry.make();
    const heard = vi.fn<(value: Metadata | null) => void>();
    const unsubscribe = registry.subscribe(data, heard);
    const first = registry.get(data);
    expect(first).toEqual({ kind: "file", byteLength: 12 });

    registry.set(query, AsyncResult.waiting(loaded));
    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 12 }, { timestamp: 2 }));
    expect(registry.get(data)).toBe(first);
    expect(heard).not.toHaveBeenCalled();

    registry.set(query, AsyncResult.success({ kind: "file", byteLength: 13 }, { timestamp: 3 }));
    expect(heard).toHaveBeenCalledExactlyOnceWith({ kind: "file", byteLength: 13 });

    unsubscribe();
    registry.dispose();
  });
});

describe("formatEnvironmentQueryError", () => {
  effectIt.effect("replaces raw RPC schema decode defects with a reload prompt", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(decodeLegacyKind("reply"));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const defectCause = Cause.die(Cause.squash(exit.cause));
        expect(isEnvironmentQuerySchemaError(defectCause)).toBe(true);
        expect(formatEnvironmentQueryError(defectCause, mSource)).toBe(
          "This page could not read the server's response. Reload to update.",
        );
      }

      const regularCause = Cause.fail(new Error("Cannot reach Fleet."));
      expect(isEnvironmentQuerySchemaError(regularCause)).toBe(false);
      expect(formatEnvironmentQueryError(regularCause, mSource)).toBe("Cannot reach Fleet.");
    }),
  );
});
