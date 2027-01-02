import { useSharedPreference } from "./useSettings";

export function useHiddenNavigationEntries() {
  return useSharedPreference("hiddenNavigationEntries");
}
