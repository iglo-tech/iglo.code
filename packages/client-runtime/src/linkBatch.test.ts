import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { linkBackOffer, linkBatchCandidates, linkBatchSummary, runLinkBatch } from "./linkBatch.ts";
import type { LinkableMachine } from "./linkRequest.ts";

const machine = (name: string, overrides: Partial<LinkableMachine> = {}): LinkableMachine => ({
  environmentId: EnvironmentId.make(`environment-${name}`),
  label: name,
  machine: "server",
  connected: true,
  connectOnly: false,
  linked: false,
  saved: null,
  urls: [`https://${name}.example.ts.net`, `http://100.64.0.1:3773`],
  ...overrides,
});
const id = (name: string) => EnvironmentId.make(`environment-${name}`);

describe("linkBatchCandidates", () => {
  it("offers only machines the client can mint a code on and has an address for", () => {
    const machines = [
      machine("ready"),
      machine("linked", { linked: true, connected: false }),
      machine("offline", { connected: false }),
      machine("connect", { connected: false, connectOnly: true }),
      machine("viewer"),
      machine("loopback", { urls: [] }),
    ];
    const writable = new Set([id("ready"), id("linked"), id("offline"), id("loopback")]);
    expect(
      linkBatchCandidates(machines, writable, "loaded").map(({ machine, blocked }) => [
        machine.label,
        blocked,
      ]),
    ).toEqual([
      ["ready", null],
      ["linked", "linked"],
      ["offline", "not_connected"],
      ["connect", "not_connected"],
      ["viewer", "no_access"],
      ["loopback", "no_address"],
    ]);
  });

  it("offers to replace the link of the machine the user came for, and of no other", () => {
    const machines = [machine("narrow", { linked: true }), machine("other", { linked: true })];
    const writable = new Set([id("narrow"), id("other")]);
    expect(
      linkBatchCandidates(machines, writable, "loaded", id("narrow")).map(({ blocked }) => blocked),
    ).toEqual([null, "linked"]);
  });
});

describe("runLinkBatch", () => {
  it("links each machine with its own code, reports each failure, and retries only those", async () => {
    const machines = ["a", "b", "c", "d", "e"].map((name) => machine(name));
    const linked: Array<unknown> = [];
    const failures: Record<string, unknown> = {
      b: new PeerLinkError({
        reason: "pairing_rejected",
        message: "The peer refused the sign-in.",
      }),
      c: new PeerLinkError({ reason: "unreachable", message: "c did not answer." }),
      d: new PeerLinkError({
        reason: "unreachable",
        message: "d answered as another environment, Impostor.",
        answeredAs: "Impostor",
      }),
    };
    const seen: Array<string> = [];
    const outcomes = await runLinkBatch({
      machines,
      mint: async (environmentId) =>
        environmentId === id("e")
          ? Result.fail(new Error("no session"))
          : Result.succeed(`code-for-${environmentId}`),
      link: async (input) => {
        linked.push(input);
        const failure = failures[input.expectedLabel ?? ""];
        return failure === undefined ? Result.succeed({}) : Result.fail(failure);
      },
      refreshLinks: () => {},
      onOutcome: (environmentId) => seen.push(environmentId),
    });

    expect(linked[0]).toEqual({
      url: "https://a.example.ts.net",
      alternateUrls: ["http://100.64.0.1:3773"],
      expectedEnvironmentId: id("a"),
      expectedLabel: "a",
      pairingCode: `code-for-${id("a")}`,
      access: "full-access",
      reciprocal: true,
    });
    // A machine with no code is never linked.
    expect(linked.length).toBe(4);
    expect(Object.fromEntries(outcomes)).toEqual({
      [id("a")]: { kind: "linked" },
      [id("b")]: {
        kind: "failed",
        failure: "code_refused",
        detail: "The peer refused the sign-in.",
      },
      [id("c")]: { kind: "failed", failure: "unreachable", detail: "c did not answer." },
      [id("d")]: {
        kind: "failed",
        failure: "wrong_environment",
        detail: "d answered as another environment, Impostor.",
      },
      [id("e")]: { kind: "failed", failure: "no_code", detail: null },
    });
    expect(seen.toSorted()).toEqual(machines.map((entry) => entry.environmentId));
    expect(linkBatchSummary(outcomes)).toEqual({
      linked: 1,
      failed: [id("b"), id("c"), id("d"), id("e")],
    });
  });

  it("never shows a failure that may carry the request and its pairing code", async () => {
    const outcomes = await runLinkBatch({
      machines: [machine("a")],
      mint: async () => Result.succeed("secret-code"),
      link: async (input) => Result.fail(new Error(`request failed: ${JSON.stringify(input)}`)),
      refreshLinks: () => {},
    });
    expect(outcomes.get(id("a"))).toEqual({ kind: "failed", failure: "other", detail: null });
  });
});

describe("linkBackOffer", () => {
  const source = {
    environmentId: id("source"),
    connected: true,
    writable: true,
    urls: ["https://source.example.ts.net"],
  };
  const target = { connected: true, offersLinks: true, writable: true, links: [] };
  const offer = (overrides: {
    readonly source?: Partial<typeof source>;
    readonly target?: Partial<Parameters<typeof linkBackOffer>[0]["target"]> | null;
  }) =>
    linkBackOffer({
      source: { ...source, ...overrides.source },
      target: overrides.target === null ? null : { ...target, ...overrides.target },
    });

  it("is offered only when the client can make the reverse link with no pasted code", () => {
    expect(offer({})).toEqual({ kind: "offered" });
    // An expired reverse link no longer counts: linking back renews it.
    expect(
      offer({ target: { links: [{ environmentId: id("source"), status: "expired" }] } }),
    ).toEqual({ kind: "offered" });
    expect(
      offer({ target: { links: [{ environmentId: id("other"), status: "reachable" }] } }),
    ).toEqual({ kind: "offered" });
  });

  it("says nothing where the user would not expect it", () => {
    for (const hidden of [
      offer({ target: null }),
      offer({ target: { connected: false } }),
      offer({ source: { connected: false } }),
      // Not known yet, or already linked back: offering could replace a working token.
      offer({ target: { links: null } }),
      offer({ target: { links: [{ environmentId: id("source"), status: "reachable" }] } }),
      offer({ target: { links: [{ environmentId: id("source"), status: "unreachable" }] } }),
    ]) {
      expect(hidden).toEqual({ kind: "hidden" });
    }
  });

  it("reports no source blocker once the target is linked back", () => {
    const linkedBack = [{ environmentId: id("source"), status: "reachable" as const }];
    const expired = [{ environmentId: id("source"), status: "expired" as const }];
    expect(offer({ source: { writable: false }, target: { links: linkedBack } })).toEqual({
      kind: "hidden",
    });
    expect(offer({ source: { urls: [] }, target: { links: linkedBack } })).toEqual({
      kind: "hidden",
    });
    expect(offer({ source: { writable: false }, target: { links: expired } })).toEqual({
      kind: "blocked",
      reason: "source_no_access",
    });
    expect(offer({ source: { urls: [] }, target: { links: null } })).toEqual({
      kind: "blocked",
      reason: "source_no_address",
    });
  });
});

describe("runLinkBatch link back", () => {
  it("reports what the server made of linking back, and keeps the link when it failed", async () => {
    const outcomes = await runLinkBatch({
      machines: [machine("a"), machine("b"), machine("c")],
      mint: async (environmentId) => Result.succeed(`code-for-${environmentId}`),
      link: async (input) =>
        Result.succeed(
          input.expectedLabel === "a"
            ? { reciprocal: { kind: "linked" as const } }
            : input.expectedLabel === "b"
              ? { reciprocal: { kind: "failed" as const, message: "b could not link back." } }
              : {},
        ),
      refreshLinks: () => {},
    });
    expect(Object.fromEntries(outcomes)).toEqual({
      [id("a")]: { kind: "linked", reciprocal: { kind: "linked" } },
      [id("b")]: {
        kind: "linked",
        reciprocal: { kind: "failed", message: "b could not link back." },
      },
      [id("c")]: { kind: "linked" },
    });
    expect(linkBatchSummary(outcomes)).toEqual({ linked: 3, failed: [] });
  });
});
