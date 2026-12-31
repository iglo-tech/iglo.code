import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { antigravitySignInEmail, makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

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
    /** The session's stored sign-in; `null` omits the file, `undefined` writes a record with no e-mail. */
    readonly token?: string | null;
    /** Reads the device's own `~/.gemini` instead of a private profile. */
    readonly device?: boolean;
    /** Intercepts `/usr/bin/security` and records calls for macOS Keychain assertions. */
    readonly keychain?: {
      readonly stdout: string;
      readonly calls: string[];
    };
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "iglo-code-agy-usage-" });
    const profile = path.join(root, input.device ? ".gemini" : "profile");
    yield* fs.makeDirectory(path.join(profile, "antigravity-acp"), { recursive: true });
    if (input.token !== null) {
      yield* fs.writeFileString(
        path.join(profile, "antigravity-acp", "antigravity-oauth-token"),
        input.token ?? "instance-token",
      );
    }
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
    const spawner =
      input.keychain === undefined
        ? realSpawner
        : ChildProcessSpawner.make((command) => {
            if (command._tag === "StandardCommand" && command.command === "/usr/bin/security") {
              input.keychain!.calls.push(command.args.join(" "));
              const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(1),
                  exitCode,
                  exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: Stream.make(new TextEncoder().encode(input.keychain!.stdout)),
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }
            return realSpawner.spawn(command);
          });
    const usage = yield* makeAntigravityUsageProbe({
      profileDirectory: profile,
      authMethod: "oauth-personal",
      environment: {
        PATH: "/usr/bin:/bin",
        GEMINI_HOME: "/elsewhere",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent",
      },
      executable: Effect.succeed({
        executablePath,
        version: input.version === undefined ? "1.5.22" : input.version,
      }),
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
    return yield* usage.probe;
  },
  (effect, input) =>
    input.platform ? Effect.provideService(effect, HostProcess.Platform, input.platform) : effect,
);

// The fake agy is a POSIX shell script.
describe("Antigravity usage limits", () => {
  it("reads the e-mail from agy's stored sign-in, as go-keyring encodes it on macOS", () => {
    const record = JSON.stringify({
      token: { access_token: "a" },
      id_token_email: " Me@Example.com ",
    });
    expect(antigravitySignInEmail(record)).toBe("me@example.com");
    expect(
      antigravitySignInEmail(`go-keyring-base64:${Buffer.from(record).toString("base64")}`),
    ).toBe("me@example.com");
    expect(
      antigravitySignInEmail(`go-keyring-encoded:${Buffer.from(record).toString("hex")}`),
    ).toBe("me@example.com");
    expect(antigravitySignInEmail(JSON.stringify({ token: {} }))).toBeUndefined();
    expect(antigravitySignInEmail("not json")).toBeUndefined();
  });

  it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
    it.effect("pools readings by the signed-in e-mail, never the token", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const script = `printf '%s' ${shellQuote(JSON.stringify(USAGE_OUTPUT))}`;
        const signedIn = (email: string, access: string) =>
          probeWith({
            platform: "linux",
            script,
            token: JSON.stringify({ token: { access_token: access }, id_token_email: email }),
          });
        const first = yield* signedIn("Someone@Example.com", "a");
        expect(first.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect((yield* signedIn("someone@example.com ", "b")).credentialFingerprint).toBe(
          first.credentialFingerprint,
        );
        expect((yield* signedIn("other@example.com", "a")).credentialFingerprint).not.toBe(
          first.credentialFingerprint,
        );
        expect(
          (yield* probeWith({ platform: "linux", script })).credentialFingerprint,
        ).toBeUndefined();
      }).pipe(Effect.scoped),
    );

    it.effect("reads the device's own sign-in and account, wherever plain agy keeps them", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = shellQuote(JSON.stringify(USAGE_OUTPUT));
        const device = yield* probeWith({
          platform: "linux",
          device: true,
          script: ({ profile }) =>
            [
              `[ "$HOME/.gemini" = ${shellQuote(profile)} ] || exit 9`,
              `[ -z "$SSH_CONNECTION$AGY_CLI_FORCE_FILE_TOKEN_STORAGE$GEMINI_HOME" ] || exit 8`,
              `if [ "$1 $2" = "login --status" ]; then echo "Signed in as Me@example.com (Google OAuth)."; exit 0; fi`,
              `printf '%s' ${payload}`,
            ].join("\n"),
        });
        expect(device.unavailable).toBeUndefined();
        const instance = yield* probeWith({
          platform: "linux",
          script: `printf '%s' ${payload}`,
          token: JSON.stringify({ id_token_email: "me@example.com" }),
        });
        expect(device.credentialFingerprint).toBe(instance.credentialFingerprint);
      }).pipe(Effect.scoped),
    );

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
            id: "gemini-5h",
            kind: "session",
            label: "Session",
            usedPercent: 100,
            resetsAt: "2026-12-02T20:37:12.000Z",
            windowDurationMins: 300,
          },
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: expect.closeTo(56.72, 2),
            resetsAt: "2026-12-08T06:54:52.000Z",
            windowDurationMins: 10080,
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT session",
            usedPercent: 0,
            windowDurationMins: 300,
          },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [
                    {
                      id: "3p-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.6,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                    {
                      id: "3p-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.9,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                    { id: "3p-daily", name: "Daily", window: "daily", remaining_fraction: 1 },
                  ],
                },
                USAGE_OUTPUT.command.data.groups[0],
              ],
            },
          },
        };
        const limits = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        expect(limits.windows.map((window) => [window.id, window.label])).toEqual([
          ["gemini-5h", "Session"],
          ["gemini-weekly", "Weekly"],
          ["3p-5h", "Claude and GPT session"],
          ["3p-weekly", "Claude and GPT weekly"],
          ["3p-daily", "Claude and GPT Daily"],
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect("treats <0.5% remaining (displayed as 0% left) as 100% exhausted", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = {
          ...USAGE_OUTPUT,
          command: {
            ...USAGE_OUTPUT.command,
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    {
                      id: "gemini-5h",
                      name: "Five Hour Limit Remaining",
                      window: "5h",
                      remaining_fraction: 0.004,
                      reset_time: "2026-12-02T20:37:12Z",
                    },
                    {
                      id: "gemini-weekly",
                      name: "Weekly Limit Remaining",
                      window: "weekly",
                      remaining_fraction: 0.006,
                      reset_time: "2026-12-08T06:54:52Z",
                    },
                  ],
                },
              ],
            },
          },
        };
        const limits = yield* probeWith({
          script: `printf '%s' ${shellQuote(JSON.stringify(payload))}`,
        });
        expect(limits.windows).toEqual([
          expect.objectContaining({ id: "gemini-5h", usedPercent: 100 }),
          expect.objectContaining({ id: "gemini-weekly", usedPercent: expect.closeTo(99.4, 2) }),
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "isolates extra instances on macOS with file storage, usage-home symlink, and no Keychain fallback",
      () =>
        Effect.gen(function* () {
          if (yield* HostProcess.isWindows) return;
          const payload = shellQuote(JSON.stringify(USAGE_OUTPUT));
          const keychainCalls: string[] = [];
          const keychain = {
            stdout: `go-keyring-base64:${Buffer.from(
              JSON.stringify({ id_token_email: "private@example.com" }),
            ).toString("base64")}`,
            calls: keychainCalls,
          };
          const businessToken = JSON.stringify({ id_token_email: "business@example.com" });
          const darwinExtra = yield* probeWith({
            platform: "darwin",
            legacyCopy: true,
            token: businessToken,
            keychain,
            script: ({ profile }) =>
              [
                `[ "$1 $2" = "usage --json" ] || exit 9`,
                `[ "$HOME" = ${shellQuote(`${profile}/usage-home`)} ] || exit 8`,
                `[ "$GEMINI_HOME" = ${shellQuote(profile)} ] || exit 7`,
                `[ "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 ] && [ "$AGY_ACP_FORCE_FILE_STORAGE" = 1 ] || exit 6`,
                `[ -L "$HOME/.gemini/antigravity-cli" ] || exit 5`,
                `[ "$(cat "$HOME/.gemini/antigravity-cli/antigravity-oauth-token")" = ${shellQuote(businessToken)} ] || exit 4`,
                `printf '%s' ${payload}`,
              ].join("\n"),
          });
          const linuxExtra = yield* probeWith({
            platform: "linux",
            token: businessToken,
            script: `printf '%s' ${payload}`,
          });
          expect(darwinExtra.unavailable).toBeUndefined();
          expect(darwinExtra.credentialFingerprint).toBe(linuxExtra.credentialFingerprint);
          expect(keychainCalls).toEqual([]);

          const missingToken = yield* probeWith({
            platform: "darwin",
            token: null,
            keychain,
            script: `printf '%s' ${payload}`,
          });
          expect(missingToken.unavailable).toBeUndefined();
          expect(missingToken.credentialFingerprint).toBeUndefined();
          expect(keychainCalls).toEqual([]);
        }).pipe(Effect.scoped),
    );

    it.effect("preserves Keychain sign-in from the real home for the default macOS instance", () =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const payload = shellQuote(JSON.stringify(USAGE_OUTPUT));
        const privateEmail = "private@example.com";
        const keychainCalls: string[] = [];
        const keychain = {
          stdout: `go-keyring-base64:${Buffer.from(
            JSON.stringify({ id_token_email: privateEmail }),
          ).toString("base64")}`,
          calls: keychainCalls,
        };
        const viaStatus = yield* probeWith({
          platform: "darwin",
          device: true,
          keychain,
          script: ({ profile }) =>
            [
              `[ "$HOME/.gemini" = ${shellQuote(profile)} ] || exit 9`,
              `[ -z "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE$GEMINI_HOME" ] || exit 8`,
              `[ -n "$SSH_CONNECTION" ] || exit 7`,
              `[ ! -e ${shellQuote(profile)}/usage-home ] || exit 6`,
              `if [ "$1 $2" = "login --status" ]; then echo "Signed in as ${privateEmail} (Google OAuth)."; exit 0; fi`,
              `printf '%s' ${payload}`,
            ].join("\n"),
        });
        expect(viaStatus.unavailable).toBeUndefined();
        expect(viaStatus.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(keychainCalls).toEqual([]);

        const viaKeychainFallback = yield* probeWith({
          platform: "darwin",
          device: true,
          keychain,
          script: [
            `if [ "$1 $2" = "login --status" ]; then exit 1; fi`,
            `printf '%s' ${payload}`,
          ].join("\n"),
        });
        expect(viaKeychainFallback.unavailable).toBeUndefined();
        expect(viaKeychainFallback.credentialFingerprint).toBe(viaStatus.credentialFingerprint);
        expect(keychainCalls).toEqual(["find-generic-password -s gemini -a antigravity -w"]);
      }).pipe(Effect.scoped),
    );

    it.effect.each([
      {
        name: "a managed account whose CLI directs the user to their administrator",
        script: `printf '%s' ${shellQuote(
          JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    description: "Contact your administrator for usage details.",
                    buckets: [],
                  },
                  { name: "Third-Party Models", buckets: [] },
                ],
              },
            },
          }),
        )}`,
        expected: { reason: "unsupported", message: expect.stringContaining("administrator") },
        externalUsage: {
          label: "Antigravity quota",
          url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
        },
      },
      {
        name: "an unexplained empty quota response",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[]}}}'`,
        expected: { reason: "probeFailed" },
      },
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
      {
        name: "full per-model buckets without a window or reset",
        script: `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-a","remaining_fraction":1},{"id":"gemini-b","remaining_fraction":1}]}]}}}'`,
        expected: { reason: "unsupported" },
      },
    ])("reports $name as unavailable", ({ script, version, expected, externalUsage }) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const limits = yield* probeWith({ script, ...(version === undefined ? {} : { version }) });
        expect(limits.windows).toEqual([]);
        expect(limits.unavailable).toMatchObject(expected);
        expect(limits.externalUsage).toEqual(externalUsage);
      }).pipe(Effect.scoped),
    );
  });
});
