import { expect, it, vi } from "vite-plus/test";

import { currentProblems, fleetRefresh } from "./fleetRefresh";

const url = "https://example.test/fleet";

it("only checks the reloaded Fleet view and shares its result across remounts", async () => {
  expect(fleetRefresh(undefined)).toBeNull();
  expect(fleetRefresh({ name: url, type: "navigate" })).toBeNull();
  expect(fleetRefresh({ name: url, type: "back_forward" })).toBeNull();
  expect(fleetRefresh({ name: "https://example.test/", type: "reload" })).toBeNull();
  const view = fleetRefresh({ name: url + "?host=lab&range=24h", type: "reload" });
  const read = vi.fn(async () => ({ state: "timeout" as const }));
  const unmounted = vi.fn();
  const received = Promise.withResolvers<unknown>();
  view?.subscribe("other", read, unmounted);
  view?.subscribe("lab", read, unmounted)?.();
  view?.subscribe("lab", read, received.resolve);
  expect(await received.promise).toMatchObject({ doctor: { state: "timeout" } });
  expect(unmounted).not.toHaveBeenCalled();
  view?.discard("lab");
  const reconnect = Promise.withResolvers<unknown>();
  view?.subscribe("lab", read, reconnect.resolve);
  expect(await reconnect.promise).toBeNull();
  expect(read).toHaveBeenCalledOnce();
});

it("limits overview work, drops unavailable peers and ends admission on navigation", async () => {
  const view = fleetRefresh({ name: url, type: "reload" });
  const first = Promise.withResolvers<null>();
  const started = vi.fn(() => first.promise);
  const completed = Promise.withResolvers<unknown>();
  for (const id of ["1", "2", "3"]) view?.subscribe(id, started, () => {});
  const skip = vi.fn(async () => null);
  view?.subscribe("offline", skip, () => {})?.();
  view?.subscribe("4", started, completed.resolve);
  expect(started).toHaveBeenCalledTimes(3);
  first.resolve(null);
  await completed.promise;
  view?.close();
  view?.subscribe("later", skip, () => {});
  expect(started).toHaveBeenCalledTimes(4);
  expect(skip).not.toHaveBeenCalled();
});

it("keeps historical OOMs and failed job scopes out of live warnings and clears recovered services", () => {
  const report = {
    state: "ready",
    checkedAt: 1,
    status: "warn",
    checks: [
      {
        id: "memory.oom",
        status: "warn",
        metrics: [
          { name: "cgroupKills", value: 1 },
          { name: "systemKills", value: 1 },
        ],
      },
      {
        id: "systemd.system",
        status: "warn",
        metrics: [
          { name: "failedOther", value: 0 },
          { name: "failedScopes", value: 1 },
        ],
      },
      { id: "systemd.user", status: "ok", metrics: [{ name: "failed", value: 0 }] },
    ],
  } as const;
  const failing = { id: "service.iglo-code", status: "fail", metrics: [] } as const;
  expect(
    currentProblems({ ...report, status: "fail", checks: [...report.checks, failing] }),
  ).toEqual([failing]);
  expect(currentProblems(report)).toEqual([]);
  expect(currentProblems({ state: "unsupported" })).toEqual([]);
  expect(currentProblems({ ...report, state: "stale", checks: [failing] })).toEqual([]);
});
