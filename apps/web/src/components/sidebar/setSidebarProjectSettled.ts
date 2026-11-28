import { readClientSettings, updateClientSettings } from "../../hooks/useSettings";

/** Settles a rail project by hand, or brings a settled one back, until new activity. */
export function setSidebarProjectSettled(projectKey: string, settled: boolean): Promise<void> {
  return updateClientSettings({
    sidebarProjectSettlements: {
      ...readClientSettings().sidebarProjectSettlements,
      [projectKey]: { settled, at: new Date().toISOString() },
    },
  });
}
