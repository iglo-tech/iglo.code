import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from `agy usage --json` 1.5.22 (descriptions trimmed).
const USAGE_OUTPUT = {
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.4327886402606964,
              reset_time: "2026-12-08T06:54:52Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-02T20:37:12Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const probeWith = Effect.fn("probeWith")(
  function* (input: {
    readonly script: string | ((paths: { home: string; profile: string }) => string);
    readonly version?: string | null;
    readonly platform?: NodeJS.Platform;
    /** A token copy left in the profile by an earlier release. */
    readonly legacyCopy?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-code-agy-usage-" });
    const profile = path.join(root, "profile");
    yield* fs.makeDirectory(path.join(profile, "antigravity-acp"), { recursive: true });
    yield* fs.writeFileString(
      path.join(profile, "antigravity-acp", "antigravity-oauth-token"),
      "instance-token",
    );
    if (input.legacyCopy) {
      const copy = path.join(profile, "usage-home", ".gemini", "antigravity-cli");
      yield* fs.makeDirectory(copy, { recursive: true });
      yield* fs.writeFileString(path.join(copy, "antigravity-oauth-token"), "stale-copy");
    }
    const executablePath = path.join(root, "agy");
    const script =
      typeof input.script === "string" ? input.script : input.script({ home, profile });
    yield* fs.writeFileString(executablePath, `#!/bin/sh\n${script}\n`);
    yield* fs.chmod(executablePath, 0o755);
    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory: profile,
      authMethod: "oauth-personal",
      environment: { PATH: "/usr/bin:/bin", GEMINI_HOME: "/elsewhere" },
      executable: Effect.succeed({
        executablePath,
        version: input.version === undefined ? "1.5.22" : input.version,
      }),
    });
    return yield* usage.probe;
  },
  (effect, input) =>
    input.platform ? Effect.provideService(effect, HostProcess.Platform, input.platform) : effect,
);

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("reads `agy usage --json` with the session's sign-in on Linux, in place", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          platform: "linux",
          legacyCopy: true,
          script: ({ profile }) =>
            [
              `[ "$1 $2" = "usage --json" ] || exit 9`,
              `[ "$GEMINI_HOME" = ${shellQuote(profile)} ] || exit 8`,
              `[ -n "$SSH_CONNECTION" ] && [ "$AGY_ACP_FORCE_FILE_STORAGE" = 1 ] || exit 7`,
              // agy usage reads its CLI folder, linked to the folder sessions sign in to.
              `[ -L "$HOME/.gemini/antigravity-cli" ] || exit 6`,
              `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = instance-token ] || exit 5`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toEqual([
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
            windowDurationMins: 300,
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("reads the Keychain sign-in from the real home on macOS", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({
          platform: "darwin",
          script: ({ home, profile }) =>
            [
              `[ "$HOME" = ${shellQuote(home)} ] || exit 8`,
              `[ "$GEMINI_HOME" = ${shellQuote(profile)} ] || exit 7`,
              `[ ! -e ${shellQuote(profile)}/usage-home ] || exit 6`,
              `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`,
            ].join("\n"),
        });
        expect(limits.unavailable).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a runtime older than 1.5.22",
        version: "1.5.21",
        script: "exit 9",
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "an unversioned runtime without the subcommand",
        version: null,
        script: `echo 'Error: unexpected argument "usage".' >&2; exit 1`,
        expected: { reason: "unsupported", message: expect.stringContaining("1.5.22") },
      },
      {
        name: "a signed-out CLI",
        script: "echo 'Error: Please sign in to view account usage.' >&2; exit 1",
        expected: { reason: "unsupported", message: expect.stringContaining("Sign in") },
      },
      {
        name: "a failed read",
        script: "echo 'Error: network unreachable' >&2; exit 1",
        expected: { reason: "probeFailed" },
      },
      {
        name: "an unexpected payload",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{}}}'`,
        expected: { reason: "probeFailed" },
      },
    ])("reports $name as unavailable", ({ script, version, expected }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
      }).pipe(Effect.scoped),
    );
  });
});
