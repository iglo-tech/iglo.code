import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import { mSource } from "gt-react";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  collectChannelSwitchTargets,
  localSwitchBlockReason,
  collectServerUpdateTargets,
  countRunningThreadsForUpdate,
  describeUpdateCapsule,
  describeUpdateEverything,
  isThreadRunningForUpdate,
  resolveFleetTargetVersion,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateActiveThreadShell,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
  activeProviderUpdateReason,
  collectUpdateEverythingResult,
  getUpdateEverythingToastView,
} from "./updateEverything.logic";
import { getProviderUpdateRunOutcome } from "@t3tools/client-runtime/provider-update-all";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed"
            ? { desktopAppUpdate: true, desktopAppChannelSwitch: true }
            : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

function refusing(
  base: UpdateEverythingMachine,
  ...targetVersions: string[]
): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      refusedUpdates: targetVersions.map((targetVersion) => ({
        targetVersion,
        reason: "old launcher",
      })),
    },
  };
}

describe("resolveFleetTargetVersion", () => {
  it("moves servers to a newer release on this app's track only", () => {
    const offered = "0.1.14-nightly.20261201.5550";
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5564")).toBe(
      "0.1.14-nightly.20261201.5564",
    );
    expect(resolveFleetTargetVersion(offered, "0.1.14-nightly.20261201.5530")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, "0.1.15")).toBe(offered);
    expect(resolveFleetTargetVersion(offered, null)).toBe(offered);
  });
});

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("nightly-service", "0.0.49-nightly.20261001.3", "boot-service"),
        machine("other-desktop", "0.0.49-nightly.20261001.3", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("another-client", "0.0.40", "boot-service", {
          activeProviderUpdate: activeProviderUpdateReason([
            {
              driver: ProviderDriverKind.make("codex"),
              instanceId: ProviderInstanceId.make("codex"),
              updateState: {
                status: "queued",
                message: "Waiting for work",
                startedAt: null,
                finishedAt: null,
                output: null,
              },
            },
          ]),
        }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
        refusing(machine("refused", "0.0.40", "boot-service"), "0.0.50", "0.0.51"),
        refusing(machine("refused-other-release", "0.0.40", "boot-service"), "0.0.49"),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
      ["refused-other-release", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["nightly-service", "on the nightly channel"],
      ["offline", "not connected"],
      ["never-connected", "still loading"],
      ["no-scope", "no permission"],
      ["another-client", "Codex · Waiting for work"],
      ["busy", "already updating"],
      ["manual", "needs a manual update"],
      ["wsl-backend", "update iglo.code on that machine"],
      ["refused", "old launcher"],
    ]);
  });
});

describe("collectChannelSwitchTargets", () => {
  const NIGHTLY = "0.1.4-nightly.20261027.3796";
  const OLD_NIGHTLY = "0.1.3-nightly.20261001.3500";
  const NEWER_NIGHTLY = "0.1.4-nightly.20261020.3700";
  // What each server reports as its database's highest migration.
  const host = (
    base: UpdateEverythingMachine,
    databaseMigration: number | undefined,
    os: "linux" | "darwin" = "linux",
  ): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        platform: { os, arch: "x64" },
        ...(databaseMigration === undefined ? {} : { databaseMigration }),
      },
    },
  });

  it("moves nightly hosts to stable only when stable knows their database", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("this-app", NIGHTLY, "desktop-managed", { hostedByThisApp: true }), 72),
        host(machine("old-service", OLD_NIGHTLY, "boot-service"), 69),
        // Service launchers refuse older versions, even when the database allows it.
        host(machine("newer-service", NEWER_NIGHTLY, "boot-service"), 69),
        host(machine("linux-desktop", OLD_NIGHTLY, "desktop-managed"), 69),
        host(machine("new-service", NIGHTLY, "boot-service"), 72),
        host(machine("old-server", "0.1.2-nightly.20260901.3000", "boot-service"), undefined),
        host(machine("mac-desktop", OLD_NIGHTLY, "desktop-managed"), 69, "darwin"),
        host(machine("preview", "0.1.3-preview.20261026.3702", "boot-service"), 69),
        host(machine("stable", "0.1.3", "boot-service"), 69),
        host(machine("stable-desktop", "0.1.2", "desktop-managed"), 68),
        // Already current, but its saved track may still say Nightly.
        host(machine("current-desktop", "0.1.3", "desktop-managed"), 69, "darwin"),
      ],
      stable,
    );

    expect(
      targets.map((target) => [
        target.serverLabel,
        target.targetVersion,
        target.channel,
        target.trackOnly ?? false,
      ]),
    ).toEqual([
      ["old-service", "0.1.3", undefined, false],
      ["linux-desktop", "0.1.3", "latest", false],
      ["stable-desktop", "0.1.3", "latest", false],
      ["current-desktop", "0.1.3", "latest", true],
    ]);
    expect(targets.every((target) => target.targetDatabaseMigration === 69)).toBe(true);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["newer-service", "run `iglo.code update --channel stable --allow-downgrade` there"],
      [
        "new-service",
        "its database has changes 0.1.3 does not support yet; stay on Nightly until Stable has them",
      ],
      ["old-server", "its server predates database checks; update it on Nightly first"],
      ["mac-desktop", "switch the Mac app on that Mac"],
      ["preview", "runs a preview build"],
    ]);
  });

  const managedHost = (base: UpdateEverythingMachine): UpdateEverythingMachine => ({
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { updates: { mode: "auto", allowNightly: false } },
      },
    },
  });

  it("moves stable hosts to nightly only when nightly knows their database", () => {
    const nightly = { channel: "nightly" as const, version: NIGHTLY, databaseMigration: 72 };
    const { targets, skipped } = collectChannelSwitchTargets(
      [
        host(machine("service", "0.1.2", "boot-service"), 70),
        // A Stable tag built a migration the latest Nightly does not have yet.
        host(machine("ahead", "0.1.3", "boot-service"), 73),
        withoutDesktopControl(machine("old-desktop", "0.1.2", "desktop-managed")),
        // Already on Nightly, so it needs an update rather than a channel switch.
        withoutDesktopControl(machine("behind-desktop", OLD_NIGHTLY, "desktop-managed")),
        machine("current", NIGHTLY, "boot-service"),
        // The server refuses a track its policy rules out, so the dialog skips it up front.
        managedHost(host(machine("no-nightly", "0.1.2", "boot-service"), 70)),
      ],
      nightly,
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", NIGHTLY],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      [
        "ahead",
        `its database has changes ${NIGHTLY} does not support yet; stay on Stable until Nightly has them`,
      ],
      ["old-desktop", "change the update track on that machine"],
      ["behind-desktop", "update iglo.code on that machine"],
      [
        "no-nightly",
        "Example Corp manages iglo.code updates. Only stable releases can be installed.",
      ],
    ]);
    // A release that publishes no migration head cannot prove the crossing safe.
    const unknown = collectChannelSwitchTargets(
      [host(machine("service", "0.1.2", "boot-service"), 70)],
      { ...nightly, databaseMigration: undefined },
    );
    expect(unknown.targets).toEqual([]);
    expect(unknown.skipped.map((entry) => entry.reason)).toEqual([
      `${NIGHTLY} does not say which database changes it supports, so the switch cannot be checked`,
    ]);
  });
});

describe("localSwitchBlockReason", () => {
  it("checks every server this app hosts, and only while connected", () => {
    const stable = { channel: "latest" as const, version: "0.1.3", databaseMigration: 69 };
    const nightly = "0.1.4-nightly.20261027.3796";

    const windows = { connected: true, databaseMigration: 69 };
    expect(localSwitchBlockReason(nightly, stable, [windows], 1, true)).toBeNull();
    // A WSL server's newer migration blocks the reinstall that would restart it.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [windows, { connected: true, databaseMigration: 72 }],
        2,
        true,
      ),
    ).toContain("does not support yet");
    // A WSL backend still starting has no client entry, so its database is unchecked.
    expect(localSwitchBlockReason(nightly, stable, [windows], 2, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    // A cached head from a disconnected server proves nothing.
    expect(
      localSwitchBlockReason(
        nightly,
        stable,
        [{ connected: false, databaseMigration: 69 }],
        1,
        true,
      ),
    ).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason("0.1.3", stable, [], 1, true)).toBeNull();
    // A primary backend still starting has no entry or bootstrap yet, unless Local environment is off.
    expect(localSwitchBlockReason(nightly, stable, [], 0, true)).toBe(
      "This app cannot switch: its server is not connected, so its database cannot be checked.",
    );
    expect(localSwitchBlockReason(nightly, stable, [], 0, false)).toBeNull();
  });
});

describe("runUpdateEverything", () => {
  const target = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    providers: [
      { driver: ProviderDriverKind.make("codex"), instanceId: ProviderInstanceId.make("codex") },
    ],
    server: {
      environmentId: EnvironmentId.make(id),
      serverLabel: id,
      selfUpdate: "boot-service",
      targetVersion: "1.2.3",
    },
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  });

  it("does not restart a host after an interrupted or rejected provider request", async () => {
    const restarts: string[] = [];
    const result = await runUpdateEverything({
      machines: [
        target("interrupted"),
        target("lost reply"),
        target("duplicate"),
        { ...target("already running"), providers: [] },
      ],
      prepareLocal: async () => null,
      updateProvider: async ({ environmentId, label }, provider) =>
        getProviderUpdateRunOutcome({
          ...provider,
          environmentId,
          machineLabel: label,
          result: AsyncResult.failure(
            label === "interrupted" ? Cause.interrupt() : Cause.fail(new Error(label)),
          ),
        }),
      activeProviderUpdate: (id) => (id === "already running" ? "Codex · Installing" : null),
      providersFinished: () => {},
      updateServer: async (target) => {
        restarts.push(target.serverLabel);
      },
      waitForHandoff: (_, finished) => finished,
    });
    expect(restarts).toEqual([]);
    expect(result.servers).toHaveLength(0);
  });

  it("names the interrupted host in a mixed update summary", async () => {
    const result = await runUpdateEverything({
      machines: [target("WH1"), target("WH2")],
      prepareLocal: async () => null,
      updateProvider: async ({ label, environmentId }, provider) =>
        label === "WH1"
          ? { status: "updated", driver: provider.driver, message: null }
          : getProviderUpdateRunOutcome({
              ...provider,
              environmentId,
              machineLabel: label,
              result: AsyncResult.failure(Cause.interrupt()),
            }),
      activeProviderUpdate: () => null,
      providersFinished: () => {},
      updateServer: async (server) => server.serverLabel,
      waitForHandoff: async (_, finished) => {
        await finished;
      },
    });
    expect(await Promise.all(result.servers)).toEqual(["WH1"]);
    const summary = collectUpdateEverythingResult(
      { localVersion: null, localFailures: [], servers: [], providers: result.providers },
      mSource,
    );
    expect(summary.updatedProviders).toBe(1);
    expect(getUpdateEverythingToastView(summary, "1.0.0", mSource)).toMatchObject({
      type: "error",
      description: expect.stringMatching(/WH2.*interrupted/i),
    });
  });

  it("advances each host after its own providers and never restarts a busy host", async () => {
    const slow = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const calls: string[] = [];
    const running = runUpdateEverything({
      machines: [target("busy"), target("ready")],
      prepareLocal: async () => null,
      updateProvider: async ({ environmentId }, { driver }) => {
        if (environmentId === "busy") {
          await slow.promise;
          return { status: "failed", line: "Codex busy" };
        }
        return { status: "updated", driver, message: null };
      },
      activeProviderUpdate: () => null,
      providersFinished: (id, failure) => calls.push(failure ?? id),
      updateServer: async (server) => {
        calls.push("restart " + server.serverLabel);
        started.resolve();
      },
      waitForHandoff: (_, finished) => finished,
    });
    await started.promise;
    expect(calls).toEqual(["ready", "restart ready"]);
    slow.resolve();
    const result = await running;
    expect(calls).toEqual(["ready", "restart ready", "Codex busy"]);
    expect(result.localVersion).toBeNull();
    expect(result.servers).toHaveLength(1);
  });
});

describe("provider update outcomes", () => {
  const opencode = (
    status: "running" | "succeeded" | "unchanged",
    message: string,
    startedAt: string | null = "2026-12-19T23:00:18.000Z",
  ) => ({
    driver: ProviderDriverKind.make("opencode"),
    instanceId: ProviderInstanceId.make("opencode"),
    updateState: {
      status,
      message,
      startedAt,
      finishedAt: status === "running" ? null : "2026-12-19T23:02:04.000Z",
      output: null,
    },
  });

  // The request answers before the debounced provider push carries its final state.
  it("trusts a settled request over a provider push that has not arrived", () => {
    const pushed = [opencode("running", "Verifying the installed version")];
    const done = opencode("succeeded", "Provider updated.");
    expect(activeProviderUpdateReason(pushed)).toBe("OpenCode · Verifying the installed version");
    // A sibling request answering later still carries the earlier running state.
    expect(activeProviderUpdateReason(pushed, mSource, [done, ...pushed])).toBeNull();
    // An update that started after the request settled is still running.
    expect(
      activeProviderUpdateReason(
        [opencode("running", "Installing", "2026-12-19T23:05:00.000Z")],
        mSource,
        [done],
      ),
    ).toBe("OpenCode · Installing");
  });

  it("restarts over an unverified update and reports it as a warning with its reason", async () => {
    const reason =
      "Update command completed, but ~/.bun/bin/opencode still reports 2.6.4 (latest 2.6.5).";
    const finished: Array<[string | null, boolean, boolean | undefined]> = [];
    const restarts: string[] = [];
    const result = await runUpdateEverything({
      machines: [
        {
          environmentId: EnvironmentId.make("mb"),
          label: "mb",
          providers: [opencode("unchanged", reason)],
          server: {
            environmentId: EnvironmentId.make("mb"),
            serverLabel: "mb",
            selfUpdate: "boot-service",
            targetVersion: "1.2.3",
          },
          handedOffVersion: null,
          startedAt: 0,
          result: null,
          failure: null,
          providerFailure: null,
        },
      ],
      prepareLocal: async () => null,
      updateProvider: async () => ({ status: "unverified", line: `mb · OpenCode: ${reason}` }),
      activeProviderUpdate: () => null,
      providersFinished: (_, failure, restart, unverified) =>
        finished.push([failure, restart, unverified]),
      updateServer: async (server) => {
        restarts.push(server.serverLabel);
      },
      waitForHandoff: (_, done) => done,
    });
    expect(finished).toEqual([[`mb · OpenCode: ${reason}`, true, true]]);
    expect(restarts).toEqual(["mb"]);
    const summary = collectUpdateEverythingResult(
      { localVersion: null, localFailures: [], servers: [], providers: result.providers },
      mSource,
    );
    expect(getUpdateEverythingToastView(summary, "1.0.0", mSource)).toEqual({
      type: "warning",
      title: "Update not verified",
      description: `mb · OpenCode: ${reason}`,
    });
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    providers: [],
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "updating" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

describe("countRunningThreadsForUpdate", () => {
  const now = DateTime.makeUnsafe("2026-12-30T10:00:00.000Z");
  const thread = (overrides: Partial<UpdateActiveThreadShell> = {}): UpdateActiveThreadShell => ({
    activityRunStatus: null,
    status: "completed",
    delegateQuotaPaused: undefined,
    pendingBackgroundTasks: [],
    runningSubagentCount: undefined,
    runningSubagentChildren: undefined,
    archivedAt: null,
    deletedAt: null,
    providerInstanceId: ProviderInstanceId.make("antigravity_firmowy"),
    ...overrides,
  });

  it("counts active runs, awaited background work, and unrepresented native subagents without double-counting delegated children", () => {
    const runningBot = thread({ activityRunStatus: "running", status: "running" });
    const waitingOnLocalJob = thread({
      status: "waiting",
      pendingBackgroundTasks: [
        { taskId: "job_1", kind: "background_task", awaited: true, description: "release:gate" },
      ],
    });
    const nativeSubagent = thread({
      status: "completed",
      runningSubagentCount: 1,
      runningSubagentChildren: [],
    });
    const quotaPausedChild = thread({
      activityRunStatus: "starting",
      status: "starting",
      delegateQuotaPaused: true,
    });
    const parentWaitingOnChild = thread({
      status: "waiting",
      pendingBackgroundTasks: [
        { taskId: "sub_1", kind: "subagent", childThreadId: ThreadId.make("child-1") },
      ],
      runningSubagentCount: 1,
      runningSubagentChildren: [ThreadId.make("child-1")],
    });
    const prWatchOnly = thread({
      status: "completed",
      pendingBackgroundTasks: [
        { taskId: "pull-request-watch:github/org/repo#1", kind: "monitor", awaited: true },
      ],
    });
    const deletedRunning = thread({
      activityRunStatus: "running",
      status: "running",
      deletedAt: now,
    });
    const claudeRunning = thread({
      activityRunStatus: "running",
      status: "running",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    });

    expect(isThreadRunningForUpdate(runningBot)).toBe(true);
    expect(isThreadRunningForUpdate(waitingOnLocalJob)).toBe(true);
    expect(isThreadRunningForUpdate(nativeSubagent)).toBe(true);
    expect(isThreadRunningForUpdate(quotaPausedChild)).toBe(false);
    expect(isThreadRunningForUpdate(parentWaitingOnChild)).toBe(false);
    expect(isThreadRunningForUpdate(prWatchOnly)).toBe(false);
    expect(isThreadRunningForUpdate(deletedRunning)).toBe(false);

    const all = [
      runningBot,
      waitingOnLocalJob,
      nativeSubagent,
      quotaPausedChild,
      parentWaitingOnChild,
      prWatchOnly,
      deletedRunning,
      claudeRunning,
    ];
    expect(countRunningThreadsForUpdate(all)).toBe(4);
    expect(
      countRunningThreadsForUpdate(all, [
        ProviderInstanceId.make("antigravity"),
        ProviderInstanceId.make("antigravity_firmowy"),
      ]),
    ).toBe(3);
    expect(countRunningThreadsForUpdate(all, [ProviderInstanceId.make("codex")])).toBe(0);
  });

  it("records deduplicated providerInstanceIds on provider update rows", () => {
    const view = describeUpdateEverything({
      localVersion: null,
      localMachines: [],
      servers: [],
      skipped: [],
      providerMachines: [
        {
          environmentId: EnvironmentId.make("wh1"),
          label: "workhorse-01",
          candidates: [
            {
              driver: ProviderDriverKind.make("antigravity"),
              instanceId: ProviderInstanceId.make("antigravity"),
            },
          ],
          matchingInstanceIds: [
            ProviderInstanceId.make("antigravity"),
            ProviderInstanceId.make("antigravity_firmowy"),
          ],
        },
      ],
    });
    expect(view.rows).toMatchObject([
      {
        environmentId: "wh1",
        providers: ["Antigravity"],
        providerInstanceIds: ["antigravity", "antigravity_firmowy"],
      },
    ]);
  });
});
