import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as MemoryBinaryResolver from "./MemoryBinaryResolver.ts";
import * as MemoryService from "./MemoryService.ts";

const projectId = ProjectId.make("project:memory");
const threadId = ThreadId.make("thread:memory");
const EMPTY_SEARCH =
  '{"responseVersion":3,"found":false,"reason":"empty_index","stale":false,"results":[]}';

// Logs each run's argv (one bracketed arg each), cwd and key, then answers like iglo.memory 0.2.0.
const fakeCli = (options: { readonly version: string; readonly body: string }) => `#!/bin/sh
dir="\${0%/*}"
printf '[%s]' "$@" >> "$dir/argv.log"; echo >> "$dir/argv.log"
pwd -P >> "$dir/cwd.log"
printf '%s\\n' "\${OPENROUTER_API_KEY-<unset>}" >> "$dir/key.log"
case "$1" in
  --version) echo '{"version":"${options.version}"}' ;;
  init)
    mkdir -p .agent/knowledge .agent/decisions
    echo '{}' > .agent/memory.json
    : > .agent/knowledge/.gitkeep
    : > .agent/decisions/.gitkeep
    echo '{"responseVersion":3,"project":"demo","credentialSource":"missing"}' ;;
  get) echo '{"responseVersion":3,"passages":[]}' ;;
  status) echo '{"responseVersion":3,"project":"demo","documents":0,"chunks":0,"index":{"vectors":0,"unembedded":0},"stale":false,"credentials":{"source":"missing"}}' ;;
  prepare) echo '{"responseVersion":3,"project":"demo","documents":0,"chunks":0,"written":0,"removed":0,"skippedDocuments":[]}' ;;
  *) ${options.body} ;;
esac
`;

const makeFixture = Effect.fn("makeFixture")(function* (
  options: {
    readonly version?: string;
    readonly body?: string;
    readonly initialized?: boolean;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-memory-" }),
  );
  const bin = path.join(root, "bin");
  const project = path.join(root, "project");
  const worktree = path.join(root, "worktree");
  for (const folder of [bin, project, worktree]) {
    yield* fileSystem.makeDirectory(folder, { recursive: true });
  }
  if (options.initialized !== false) {
    for (const folder of [project, worktree]) {
      yield* fileSystem.makeDirectory(path.join(folder, ".agent"));
      yield* fileSystem.writeFileString(path.join(folder, ".agent/memory.json"), "{}");
    }
  }
  const cli = path.join(bin, "iglo.memory");
  yield* fileSystem.writeFileString(
    cli,
    fakeCli({
      version: options.version ?? "0.2.0",
      body: options.body ?? `echo '${EMPTY_SEARCH}'`,
    }),
  );
  yield* fileSystem.chmod(cli, 0o755);
  const log = (name: string) =>
    fileSystem.readFileString(path.join(bin, name)).pipe(
      Effect.map((text) => text.split("\n").filter(Boolean)),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  return { bin, project, worktree, cli, log };
});
type Fixture = Effect.Success<ReturnType<typeof makeFixture>>;

const settingsWith = (
  memory: Partial<ServerSettings["memory"]>,
  extra: Partial<ServerSettings> = {},
) => ({
  ...DEFAULT_SERVER_SETTINGS,
  ...extra,
  memory: { ...DEFAULT_SERVER_SETTINGS.memory, ...memory },
});

const memoryLayer = (
  fixture: Fixture,
  settings: ServerSettings = DEFAULT_SERVER_SETTINGS,
  runner: Layer.Layer<
    ProcessRunner.ProcessRunner,
    never,
    NodeServices.NodeServices
  > = ProcessRunner.layer,
) =>
  MemoryService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        MemoryBinaryResolver.layer,
        runner,
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed(settings),
          streamChanges: Stream.never,
        }),
        Layer.mock(SecretResolver.SecretResolver)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.succeed(
              id === threadId
                ? { ...liveThreadShell(threadId), projectId, worktreePath: fixture.worktree }
                : null,
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId
                ? Option.some({
                    id: projectId,
                    title: "Memory",
                    workspaceRoot: fixture.project,
                    defaultModelSelection: null,
                    scripts: [],
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                    deletedAt: null,
                  })
                : Option.none(),
            ),
        }),
      ),
    ),
    // An ambient key must never reach the CLI; PATH finds the fake.
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        PATH: `${fixture.bin}:/usr/bin:/bin`,
        OPENROUTER_API_KEY: "ambient-key",
      }),
    ),
  );

const memory = MemoryService.MemoryService;

it.layer(NodeServices.layer)("MemoryService", (it) => {
  it.effect(
    "runs each command with its exact argv in the thread's worktree, checking the version once",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture();
        yield* Effect.gen(function* () {
          const service = yield* memory;
          const target = { threadId };
          yield* service.search(target, {
            query: "-how do refresh tokens work",
            path: ".agent/decisions",
            limit: 3,
          });
          yield* service.search(target, { query: "plain" });
          yield* service.get(target, ["sha256:a", "sha256:b"]);
          yield* service.status(target);
          yield* service.prepare(target);
        }).pipe(Effect.provide(memoryLayer(fixture)));

        assert.deepEqual(yield* fixture.log("argv.log"), [
          "[--version]",
          "[search][--path][.agent/decisions][-n][3][--][-how do refresh tokens work]",
          "[search][--][plain]",
          "[get][sha256:a][sha256:b]",
          "[status]",
          "[prepare]",
        ]);
        assert.deepEqual((yield* fixture.log("cwd.log")).slice(1), Array(5).fill(fixture.worktree));
      }),
  );

  it.effect("passes only iglo.code's own key, never an ambient one", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const statusWith = (settings: ServerSettings) =>
        memory.pipe(
          Effect.flatMap((service) => service.status({ projectId })),
          Effect.provide(memoryLayer(fixture, settings)),
        );
      yield* statusWith(DEFAULT_SERVER_SETTINGS);
      yield* statusWith(settingsWith({ openrouterApiKey: "own-key" }));
      yield* statusWith(
        settingsWith(
          { keySource: "cloudSpeech", openrouterApiKey: "own-key" },
          { cloudSpeechCredentials: { openai: "", xai: "", openrouter: "speech-key" } },
        ),
      );
      const keys = yield* fixture.log("key.log");
      assert.deepEqual(
        keys.filter((_, index) => index % 2 === 1),
        ["<unset>", "own-key", "speech-key"],
      );
    }),
  );

  it.effect("refuses a CLI older than 0.2.0 and a response version other than 3", () =>
    Effect.gen(function* () {
      const old = yield* makeFixture({ version: "0.1.9" });
      const tooOld = yield* memory.pipe(
        Effect.flatMap((service) => service.search({ projectId }, { query: "q" })),
        Effect.flip,
        Effect.provide(memoryLayer(old)),
      );
      assert.deepInclude(tooOld, {
        _tag: "MemoryCliIncompatible",
        reason: "version",
        version: "0.1.9",
      });
      assert.deepEqual(yield* old.log("argv.log"), ["[--version]"]);

      const newer = yield* makeFixture({ body: `echo '{"responseVersion":4,"results":[]}'` });
      const unreadable = yield* memory.pipe(
        Effect.flatMap((service) => service.search({ projectId }, { query: "q" })),
        Effect.flip,
        Effect.provide(memoryLayer(newer)),
      );
      assert.deepInclude(unreadable, { _tag: "MemoryCliIncompatible", reason: "responseVersion" });
    }),
  );

  it.effect("maps the CLI's error JSON to MemoryCliError and reports it in the status", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        body: `echo '{"error":{"code":"RATE_LIMITED","message":"Slow down.","action":"Wait.","retryable":true,"retryAfterSeconds":7}}'; exit 1`,
      });
      yield* Effect.gen(function* () {
        const service = yield* memory;
        const error = yield* Effect.flip(service.search({ threadId }, { query: "q" }));
        assert.deepInclude(error, {
          _tag: "MemoryCliError",
          code: "RATE_LIMITED",
          message: "Slow down.",
          action: "Wait.",
          retryable: true,
          retryAfterSeconds: 7,
        });
        const status = yield* service.getStatus;
        assert.deepEqual(status.lastError, { code: "RATE_LIMITED", message: "Slow down." });
        assert.deepEqual(status.binary, {
          source: "path",
          path: fixture.cli,
          version: "0.2.0",
          compatible: true,
        });
        assert.equal(status.keySource, "none");
      }).pipe(Effect.provide(memoryLayer(fixture)));
    }),
  );

  it.effect("stops reading past 1 MB of output", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ body: "head -c 1100000 /dev/zero | tr '\\0' a" });
      const error = yield* memory.pipe(
        Effect.flatMap((service) => service.search({ projectId }, { query: "q" })),
        Effect.flip,
        Effect.provide(memoryLayer(fixture)),
      );
      assert.deepInclude(error, { _tag: "MemoryCliProcessError", reason: "outputLimit" });
    }),
  );

  it.effect("runs the CLI with a 45 s timeout and reports a timeout as such", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const runs: Array<ProcessRunner.ProcessRunInput> = [];
      const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => {
          runs.push(input);
          return input.args[0] === "--version"
            ? Effect.succeed({
                stdout: '{"version":"0.2.0"}',
                stderr: "",
                code: 0 as never,
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.fail(
                new ProcessRunner.ProcessTimeoutError({
                  command: input.command,
                  argumentCount: input.args.length,
                  timeoutMs: 45_000,
                }),
              );
        },
      });
      const error = yield* memory.pipe(
        Effect.flatMap((service) => service.prepare({ projectId })),
        Effect.flip,
        Effect.provide(memoryLayer(fixture, DEFAULT_SERVER_SETTINGS, runner)),
      );
      assert.deepInclude(error, { _tag: "MemoryCliProcessError", reason: "timeout" });
      assert.deepEqual(
        runs.map(({ timeout, maxOutputBytes }) => ({ timeout, maxOutputBytes })),
        Array(2).fill({ timeout: "45 seconds", maxOutputBytes: 1024 * 1024 }),
      );
    }),
  );

  it.effect(
    "needs memory on here, on for the project, and .agent/memory.json in the workspace",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({ initialized: false });
        const fileSystem = yield* FileSystem.FileSystem;
        const reasonFor = (target: MemoryService.MemoryTarget, settings?: ServerSettings) =>
          memory.pipe(
            Effect.flatMap((service) => service.status(target)),
            Effect.flip,
            Effect.map((error) => (error._tag === "MemoryNotEnabled" ? error.reason : error._tag)),
            Effect.provide(memoryLayer(fixture, settings)),
          );
        const enabled = (target: MemoryService.MemoryTarget) =>
          memory.pipe(
            Effect.flatMap((service) => service.isEnabled(target)),
            Effect.provide(memoryLayer(fixture)),
          );

        assert.equal(yield* reasonFor({ projectId }), "projectNotInitialized");
        yield* fileSystem.makeDirectory(`${fixture.project}/.agent`);
        yield* fileSystem.writeFileString(`${fixture.project}/.agent/memory.json`, "{}");
        // A thread works in its worktree, which has no memory.json yet.
        assert.isTrue(yield* enabled({ projectId }));
        assert.isFalse(yield* enabled({ threadId }));
        assert.equal(yield* reasonFor({ threadId }), "projectNotInitialized");
        assert.equal(
          yield* reasonFor(
            { projectId },
            settingsWith(
              {},
              { projectSettingsOverrides: { [projectId]: { memoryEnabled: false } } },
            ),
          ),
          "projectDisabled",
        );
        assert.equal(yield* reasonFor({ projectId }, settingsWith({ enabled: false })), "disabled");
        assert.deepEqual(yield* fixture.log("argv.log"), []);
      }),
  );

  it.effect("initializes a project without a key and lists the files to commit", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ initialized: false });
      const result = yield* memory.pipe(
        Effect.flatMap((service) => service.initProject(projectId)),
        Effect.provide(memoryLayer(fixture, settingsWith({ openrouterApiKey: "own-key" }))),
      );
      assert.deepEqual(result, {
        project: "demo",
        files: [".agent/memory.json", ".agent/knowledge/.gitkeep", ".agent/decisions/.gitkeep"],
      });
      assert.deepEqual(yield* fixture.log("argv.log"), ["[--version]", "[init][--no-credentials]"]);
      assert.equal((yield* fixture.log("cwd.log"))[1], fixture.project);
      assert.deepEqual(yield* fixture.log("key.log"), ["<unset>", "<unset>"]);
    }),
  );

  it.effect("runs only the configured binary when one is set", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const error = yield* memory.pipe(
        Effect.flatMap((service) => service.status({ projectId })),
        Effect.flip,
        Effect.provide(
          memoryLayer(fixture, settingsWith({ binaryPath: `${fixture.bin}/missing` })),
        ),
      );
      assert.deepInclude(error, {
        _tag: "MemoryBinaryNotFound",
        source: "settings",
        path: `${fixture.bin}/missing`,
      });
      assert.deepEqual(yield* fixture.log("argv.log"), []);
    }),
  );
});
