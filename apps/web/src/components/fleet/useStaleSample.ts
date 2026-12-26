import { deadlineAfter, deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import { useSyncExternalStore } from "react";
import type { FleetHost } from "./fleetHosts";

export function useExpired(host: FleetHost, at: number | undefined, ttl: number) {
  const local = at === undefined ? null : at - toServerClock(host.environmentId, 0);
  const clock = deadlineStore(local === null ? null : local + ttl);
  const expired = useSyncExternalStore(clock.subscribe, clock.getSnapshot);
  return expired || (local !== null && local > deadlineAfter(10_000));
}

export function useStaleSample(host: FleetHost, snapshot: HostHealthSnapshot | null) {
  return useExpired(host, snapshot?.sampledAt, 30_000);
}
