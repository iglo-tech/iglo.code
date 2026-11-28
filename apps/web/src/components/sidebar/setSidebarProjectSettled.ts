import { persistClientSettingsUpdate } from "../../hooks/useSettings";

/**
 * Settles a rail project by hand, or brings a settled one back, until new activity. The time
 * never falls before the project's last activity, which another machine's clock may have put
 * ahead of this browser's.
 */
export function setSidebarProjectSettled(
  projectKey: string,
  settled: boolean,
  lastActivityMs: number | undefined,
): Promise<unknown> {
  const at = new Date(Math.max(Date.now(), lastActivityMs ?? 0)).toISOString();
  // Reads the record inside the update, so settles queued in other tabs or before hydration stay.
  return persistClientSettingsUpdate((current) => ({
    ...current,
    sidebarProjectSettlements: {
      ...current.sidebarProjectSettlements,
      [projectKey]: { settled, at },
    },
  }));
}
