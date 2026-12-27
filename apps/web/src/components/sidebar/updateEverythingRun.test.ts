import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerConfig,
  ServerSelfUpdateOutcome,
  ServerProvider,
} from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { serverEnvironment } from "~/state/server";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as environments from "~/state/environments";
import { toastManager } from "../ui/toast";
import type { ServerUpdateOutcome, ServerUpdateTarget } from "../ServerUpdateAction";
import type { UpdateEverythingRun } from "./updateEverything.logic";
import {
  beginUpdateRun,
  readUpdateEverythingRun,
  retryFailedUpdateRunServers,
  setUpdateEverythingRun,
  startDesktopUpdateLaunchNotice,
} from "./updateEverythingRun";

function relaunchWhileRestarting(environmentId: EnvironmentId, updateId?: string) {
  const now = 1_800_000_000_000;
  vi.useFakeTimers({ now });
  const store = new Map([
    [
      "t3code:update-everything-result:v1",
      JSON.stringify({
        savedAt: now,
        localVersion: null,
        updatedServers: 0,
        updatedProviders: 0,
        failures: [],
        handedOff: [
          {
            environmentId,
            label: "Slow",
            targetVersion: "9.9.9",
            startedAt: now,
            ...(updateId === undefined ? {} : { updateId }),
          },
        ],
      }),
    ],
  ]);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      removeItem: (key: string) => store.delete(key),
    },
  });
  return startDesktopUpdateLaunchNotice();
}

describe("startDesktopUpdateLaunchNotice", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setUpdateEverythingRun(() => null);
  });

  it("keeps a server that is still restarting from looking idle after the app relaunches", async () => {
    const environmentId = EnvironmentId.make("slow-machine");
    const stop = relaunchWhileRestarting(environmentId);
    try {
      // Lets the registry run its cleanup of unobserved atoms before the UI mounts.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(appAtomRegistry.get(serverEnvironment.updateStateAtom(environmentId))).toMatchObject({
        status: "running",
        stage: "resuming",
        targetVersion: "9.9.9",
      });
    } finally {
      await vi.advanceTimersByTimeAsync(32 * 60 * 1000);
      stop();
    }
  });

  it("clears the restored state when the server never comes back", async () => {
    const environmentId = EnvironmentId.make("lost-machine");
    const stateAtom = serverEnvironment.updateStateAtom(environmentId);
    const stop = relaunchWhileRestarting(environmentId);
    // Observed like the UI does, so the registry cannot reset it by dropping the atom.
    const release = appAtomRegistry.mount(stateAtom);
    try {
      await vi.advanceTimersByTimeAsync(32 * 60 * 1000);
      expect(appAtomRegistry.get(stateAtom)).toEqual({ status: "idle" });
    } finally {
      release();
      stop();
    }
  });

  it("reports this update's rollback instead of restarting until the timeout", async () => {
    const environmentId = EnvironmentId.make("rolled-back-machine");
    const stateAtom = serverEnvironment.updateStateAtom(environmentId);
    const outcomeAtom = Atom.make<AsyncResult.AsyncResult<ServerSelfUpdateOutcome>>(
      AsyncResult.initial(),
    );
    using _outcome = vi.spyOn(serverEnvironment, "updateOutcome").mockReturnValue(outcomeAtom);
    using addToast = vi.spyOn(toastManager, "add");
    const stop = relaunchWhileRestarting(environmentId, "update-2");
    const release = appAtomRegistry.mount(stateAtom);
    const outcome = (id: string, reason: string) =>
      AsyncResult.success<ServerSelfUpdateOutcome>({
        id,
        fromVersion: "9.9.8",
        targetVersion: "9.9.9",
        status: "rolled-back",
        reason,
      });
    try {
      expect(appAtomRegistry.get(stateAtom)).toMatchObject({
        status: "running",
        updateId: "update-2",
      });
      appAtomRegistry.set(outcomeAtom, outcome("update-1", "an earlier attempt"));
      expect(appAtomRegistry.get(stateAtom)).toMatchObject({ status: "running" });

      appAtomRegistry.set(outcomeAtom, outcome("update-2", "candidate-exited:1"));
      expect(appAtomRegistry.get(stateAtom)).toEqual({ status: "idle" });
      expect(addToast).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          description: expect.objectContaining({
            props: expect.objectContaining({ children: "Slow: candidate-exited:1" }),
          }),
          data: expect.objectContaining({ copyText: "Slow: candidate-exited:1" }),
        }),
      );
    } finally {
      release();
      stop();
    }
  });
});

describe("update when idle", () => {
  const run: UpdateEverythingRun = {
    phase: "updating",
    localVersion: null,
    restartAt: null,
    machines: ["a", "b"].map((label) => ({
      environmentId: EnvironmentId.make(label),
      label,
      providers: [],
      server: null,
      handedOffVersion: null,
      result: null,
      failure: null,
      providerFailure: null,
      startedAt: 0,
    })),
  };

  afterEach(() => {
    readUpdateEverythingRun()?.idleWait?.cancel();
    setUpdateEverythingRun(() => null);
    vi.useRealTimers();
  });

  it("requires consecutive fleet-wide idle checks and claims the run only once", async () => {
    vi.useFakeTimers();
    let busy: string | null = "a";
    const pending = beginUpdateRun(run, async (id) => (busy === "unknown" ? null : id !== busy));
    expect(await beginUpdateRun(run)).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    busy = "b";
    await vi.advanceTimersByTimeAsync(5_000);
    busy = null;
    await vi.advanceTimersByTimeAsync(5_000);
    busy = "unknown";
    await vi.advanceTimersByTimeAsync(2_000);
    expect([...(readUpdateEverythingRun()?.idleWait?.activity.values() ?? [])]).toEqual([
      "unavailable",
      "unavailable",
    ]);
    busy = null;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(readUpdateEverythingRun()?.idleWait).toBeDefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toBe(true);
    expect(readUpdateEverythingRun()?.idleWait).toBeUndefined();
    expect(await beginUpdateRun(run)).toBe(false);
  });

  it("blocks the group if one host disconnects while another is answering", async () => {
    vi.useFakeTimers();
    let connected = true;
    let disconnect = false;
    const pending = beginUpdateRun(
      run,
      async (id) => {
        if (disconnect && id === "b") connected = false;
        return true;
      },
      (id) => id !== "a" || connected,
    );
    await vi.advanceTimersByTimeAsync(0);
    disconnect = true;
    await vi.advanceTimersByTimeAsync(2_000);
    const waiting = readUpdateEverythingRun()?.idleWait;
    expect(waiting?.activity.get(EnvironmentId.make("a"))).toBe("unavailable");
    waiting?.cancel();
    expect(await pending).toBe(false);
  });

  it("ignores an idle response after cancellation even if a replacement run has started", async () => {
    const probe = Promise.withResolvers<boolean>();
    const pending = beginUpdateRun(run, () => probe.promise);
    readUpdateEverythingRun()?.idleWait?.cancel();
    expect(await beginUpdateRun(run)).toBe(true);
    probe.resolve(true);
    expect(await pending).toBe(false);
    expect(readUpdateEverythingRun()).toBe(run);
  });
});

describe("retryFailedUpdateRunServers", () => {
  it("settles a failed server that already restarted on the target and retries only the others", () => {
    const targetVersion = "9.9.9";
    const serverVersions = new Map([
      [EnvironmentId.make("already-updated"), targetVersion],
      [EnvironmentId.make("behind"), "9.9.8"],
      [EnvironmentId.make("installing"), "9.9.8"],
    ]);
    using _config = vi
      .spyOn(serverEnvironment, "configValueAtom")
      .mockImplementation((environmentId) =>
        Atom.make({
          environment: { serverVersion: serverVersions.get(environmentId!) },
        } as unknown as ServerConfig),
      );
    using _providers = vi.spyOn(environments, "readEnvironmentProviders").mockImplementation((id) =>
      id === "installing"
        ? [
            {
              driver: ProviderDriverKind.make("codex"),
              updateState: { status: "running", message: "Installing" },
            } as ServerProvider,
          ]
        : [],
    );
    const rejection = "Remote updates must select a newer server version.";
    const failedMachine = (environmentId: EnvironmentId) => ({
      environmentId,
      label: environmentId,
      providers: [],
      server: {
        environmentId,
        serverLabel: environmentId,
        selfUpdate: "boot-service" as const,
        targetVersion,
      },
      handedOffVersion: null,
      startedAt: 0,
      result: "failed" as const,
      failure: rejection,
      providerFailure: null,
    });
    setUpdateEverythingRun(() => ({
      localVersion: null,
      phase: "updating",
      restartAt: null,
      machines: [...serverVersions.keys()].map(failedMachine),
    }));
    const update = vi.fn(
      (_target: ServerUpdateTarget) => new Promise<ServerUpdateOutcome>(() => {}),
    );

    retryFailedUpdateRunServers(update);

    let run: UpdateEverythingRun | null = null;
    setUpdateEverythingRun((current) => {
      run = current;
      return null;
    });
    expect(update.mock.calls.map(([target]) => target.environmentId)).toEqual(["behind"]);
    expect(
      (run as UpdateEverythingRun | null)?.machines.map(({ environmentId, result, server }) => ({
        environmentId,
        result,
        retryable: server !== null,
      })),
    ).toEqual([
      { environmentId: "already-updated", result: "done", retryable: false },
      { environmentId: "behind", result: null, retryable: true },
      { environmentId: "installing", result: "failed", retryable: true },
    ]);
  });
});
