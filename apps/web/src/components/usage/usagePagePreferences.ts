import type { ClientSettings } from "@t3tools/contracts/settings";

import { saveSharedPreference } from "../../hooks/useSettings";

export type UsagePagePreferences = ClientSettings["usagePage"];

export function saveUsagePagePreferences(patch: Partial<UsagePagePreferences>): void {
  void saveSharedPreference("usagePage", (current) => ({ ...current, ...patch }));
}
