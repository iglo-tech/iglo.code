import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Terminal from "effect/Terminal";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { upsertServiceEnv } from "./service.ts";
import { connectEnabled, planRoutes, statusCommand, upCommand } from "./up.ts";

const none = Option.none<boolean>();

it.each([
  {
    label: "a new machine starts from T3 Connect and asks",
    setup: { installed: false, connect: false, tailscale: false },
    flags: { connect: none, tailscale: none },
    expected: { routes: { connect: true, tailscale: false }, ask: ["connect", "tailscale"] },
  },
  {
    label: "a build without T3 Connect never offers it",
    setup: { installed: false, connect: null, tailscale: false },
    flags: { connect: none, tailscale: none },
    expected: { routes: { connect: false, tailscale: false }, ask: ["tailscale"] },
  },
  {
    label: "a rerun starts from the current setup",
    setup: { installed: true, connect: false, tailscale: true },
    flags: { connect: none, tailscale: none },
    expected: { routes: { connect: false, tailscale: true }, ask: ["connect", "tailscale"] },
  },
  {
    label: "a route flag on a new machine turns on only that route",
    setup: { installed: false, connect: false, tailscale: false },
    flags: { connect: none, tailscale: Option.some(true) },
    expected: { routes: { connect: false, tailscale: true }, ask: [] },
  },
  {
    label: "a route flag asks nothing and keeps the other route",
    setup: { installed: true, connect: true, tailscale: true },
    flags: { connect: none, tailscale: Option.some(false) },
    expected: { routes: { connect: true, tailscale: false }, ask: [] },
  },
])("$label", ({ setup, flags, expected }) => {
  expect(planRoutes(setup, flags)).toEqual(expected);
});

const SERVICE = {
  supported: true,
  installed: true,
  current: true,
  unitPath: "/home/me/.config/systemd/user/iglo.code.service",
  logPath: "/home/me/.iglo.code/userdata/logs/boot-service.log",
} as const;

it.each([
  {
    label: "a CLI managed link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: false,
    revoked: false,
    on: true,
  },
  {
    label: "a link the app made",
    cliDesired: false,
    cliMode: "managed",
    managedTunnel: true,
    revoked: false,
    on: true,
  },
  {
    label: "a publish-only link with an old tunnel config",
    cliDesired: true,
    cliMode: "publish_only",
    managedTunnel: true,
    revoked: false,
    on: false,
  },
  {
    label: "a revoked link",
    cliDesired: true,
    cliMode: "managed",
    managedTunnel: true,
    revoked: true,
    on: false,
  },
] as const)("T3 Connect is on for $label: $on", ({ label: _, on, ...link }) => {
  expect(connectEnabled(link)).toBe(on);
});

// Prompts run only when both streams are terminals.
const asTerminal = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

const answering = (text: string) =>
  Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Queue.unbounded<Terminal.Size, Cause.Done>(),
    readInput: Effect.gen(function* () {
      const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
      yield* Queue.offer(input, {
        input: Option.some(text),
        key: { name: text, ctrl: false, meta: false, shift: false },
      });
      return input;
    }),
    readLine: Effect.succeed(text),
    display: () => Effect.void,
  });

it.layer(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
)("iglo.code up", (it) => {
  it.effect.each<{
    readonly label: string;
    readonly installed: boolean;
    readonly status?: Partial<BootService.BootServiceStatus>;
    readonly installFails?: boolean;
    readonly restartFails?: boolean;
    readonly fails?: boolean;
    readonly reportStatus?: boolean;
    /** Runs as if in a terminal, answering each question with this text. */
    readonly answer?: string;
    /** Lines the run prints, with `<baseDir>` standing for the test's home. */
    readonly prints?: ReadonlyArray<string>;
    readonly omits?: string;
    readonly json?: object;
    readonly env: string;
    readonly args: ReadonlyArray<string>;
    readonly installs: number;
    readonly restarts: number;
    readonly envAfter: string;
  }>([
    {
      label: "nothing changed",
      installed: true,
      env: "IGLO_CODE_TAILSCALE_SERVE=false\n",
      args: ["--no-tailscale"],
      installs: 0,
      restarts: 0,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=false\n",
    },
    {
      label: "Tailscale Serve turns on",
      prints: ["Run `iglo.code pair --base-dir <baseDir>`."],
      installed: true,
      env: "IGLO_CODE_TAILSCALE_SERVE=false\n",
      args: ["--tailscale"],
      installs: 0,
      restarts: 1,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=true\n",
    },
    {
      label: "a new service starts with its settings",
      installed: false,
      env: "",
      args: ["--tailscale"],
      installs: 1,
      restarts: 0,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=true\n",
    },
    {
      label: "preserves multiline values under keys with punctuation",
      installed: false,
      env: 'build.profile="local\nIGLO_CODE_TAILSCALE_SERVE=false\n"\napp:mode="dev\nIGLO_CODE_TAILSCALE_SERVE=false\n"\n',
      args: ["--tailscale"],
      installs: 1,
      restarts: 0,
      envAfter:
        'build.profile="local\nIGLO_CODE_TAILSCALE_SERVE=false\n"\napp:mode="dev\nIGLO_CODE_TAILSCALE_SERVE=false\n"\nIGLO_CODE_TAILSCALE_SERVE=true\n',
    },
    {
      label: "a failed update keeps service.env matching the old service",
      // The old service still runs, so no foreground server is offered.
      prints: ["Fix that, then run `iglo.code up --base-dir <baseDir>` again."],
      installed: true,
      status: { current: false },
      installFails: true,
      env: "",
      args: ["--no-tailscale"],
      installs: 0,
      restarts: 0,
      envAfter: "",
    },
    {
      label: "a failed restart puts service.env back and restarts on it",
      installed: true,
      restartFails: true,
      env: "IGLO_CODE_TAILSCALE_SERVE=false\n",
      args: ["--tailscale"],
      installs: 0,
      restarts: 2,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=false\n",
    },
    {
      label: "declining an update changes nothing",
      installed: true,
      status: { current: false },
      answer: "n",
      env: "IGLO_CODE_TAILSCALE_SERVE=false\n",
      args: ["--tailscale"],
      installs: 0,
      restarts: 0,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=false\n",
    },
    {
      label: "no service manager still records the choice",
      installed: false,
      status: { supported: false },
      env: "",
      args: ["--tailscale"],
      installs: 0,
      restarts: 0,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=true\n",
    },
    {
      label: "an older install's LAN setting is dropped",
      installed: true,
      env: "IGLO_CODE_LAN=true\n",
      args: ["--yes"],
      installs: 0,
      restarts: 0,
      envAfter: "IGLO_CODE_TAILSCALE_SERVE=false\n",
    },
  ])("keeps service changes and access settings consistent: $label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-test-" });
      yield* fs.writeFileString(`${baseDir}/service.env`, input.env);
      let installs = 0;
      let restarts = 0;
      const status = {
        ...SERVICE,
        installed: input.installed,
        current: input.installed,
        ...input.status,
      };
      const bootService = BootService.BootService.of({
        status: Effect.succeed(status),
        withStopped: (operation) => operation,
        restart: Effect.sync(() => restarts++).pipe(
          Effect.andThen(
            input.restartFails === true
              ? Effect.fail(new BootService.BootServiceCommandError({ step: "restart" }))
              : Effect.succeed("restarted" as const),
          ),
        ),
        install: () =>
          status.otherBaseDir !== undefined
            ? Effect.fail(
                new BootService.BootServiceOtherBaseDirError({
                  installedBaseDir: status.otherBaseDir,
                  baseDir,
                }),
              )
            : input.installFails === true
              ? Effect.fail(
                  new BootService.BootServicePrerequisiteError({ problem: "linger-disabled" }),
                )
              : Effect.sync(() => {
                  installs++;
                  return {
                    program: ["t3"],
                    baseDir,
                    unitPath: status.unitPath,
                    logPath: status.logPath,
                  };
                }),
        uninstall: Effect.succeed(false),
      });

      if (input.answer !== undefined) yield* asTerminal;
      const run = input.reportStatus
        ? Command.runWith(statusCommand, { version: packageJson.version })
        : Command.runWith(upCommand, { version: packageJson.version });
      const { exit, lines } = yield* run(["--base-dir", baseDir, ...input.args]).pipe(
        Effect.provideService(BootService.BootService, bootService),
        Effect.provideService(HostProcess.Environment, {}),
        input.answer === undefined
          ? (effect) => effect
          : Effect.provideService(Terminal.Terminal, answering(input.answer)),
        Effect.exit,
        Effect.zipWith(TestConsole.logLines, (exit, lines) => ({
          exit,
          lines: lines.map(String),
        })),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      for (const line of input.prints ?? []) {
        expect(lines.join("\n")).toContain(line.replace("<baseDir>", baseDir));
      }
      if (input.omits !== undefined) {
        expect(lines.join("\n")).not.toContain(input.omits);
      }
      if (input.json !== undefined) {
        expect(JSON.parse(lines.join("\n"))).toMatchObject(input.json);
      }
      expect(exit._tag).toBe(
        input.restartFails === true || input.fails === true ? "Failure" : "Success",
      );
      expect({ installs, restarts }).toEqual({
        installs: input.installs,
        restarts: input.restarts,
      });
      expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe(input.envAfter);
    }),
  );
});

it("rewrites only the named service.env keys and keeps the user's lines", () => {
  const before = [
    "# my settings",
    "IGLO_CODE_PORT=4000",
    "export IGLO_CODE_TAILSCALE_SERVE=0",
    "IGLO_CODE_TAILSCALE_SERVE=1",
    "",
  ];
  expect(
    upsertServiceEnv(before.join("\n"), {
      IGLO_CODE_TAILSCALE_SERVE: "true",
      IGLO_CODE_HOST: undefined,
    }),
  ).toBe(["# my settings", "IGLO_CODE_PORT=4000", "IGLO_CODE_TAILSCALE_SERVE=true", ""].join("\n"));
  expect(upsertServiceEnv("", { IGLO_CODE_TAILSCALE_SERVE: "false" })).toBe(
    "IGLO_CODE_TAILSCALE_SERVE=false\n",
  );
  expect(
    upsertServiceEnv(
      'IGLO_CODE_TAILSCALE_SERVE="a\nb"\nCUSTOM="x\nIGLO_CODE_TAILSCALE_SERVE=y"\nIGLO_CODE_TAILSCALE_SERVE=true\n',
      {
        IGLO_CODE_TAILSCALE_SERVE: "false",
      },
    ),
  ).toBe('IGLO_CODE_TAILSCALE_SERVE=false\nCUSTOM="x\nIGLO_CODE_TAILSCALE_SERVE=y"\n');
  expect(
    upsertServiceEnv(
      'IGLO_CODE_TAILSCALE_SERVE=\u00a0"unused\nCUSTOM=keep\nEND="\nIGLO_CODE_TAILSCALE_SERVE=true\n',
      {
        IGLO_CODE_TAILSCALE_SERVE: "false",
      },
    ),
  ).toBe('IGLO_CODE_TAILSCALE_SERVE=false\nCUSTOM=keep\nEND="\n');
  const long = `CUSTOM="${"\n".repeat(130_000)}"\n`;
  expect(
    upsertServiceEnv(`${long}IGLO_CODE_TAILSCALE_SERVE=true\n`, {
      IGLO_CODE_TAILSCALE_SERVE: "false",
    }),
  ).toBe(`${long}IGLO_CODE_TAILSCALE_SERVE=false\n`);
});
