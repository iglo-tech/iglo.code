import { useSharedPreference } from "~/hooks/useSettings";

export function useHideTestFiles() {
  return useSharedPreference("diffHideTestFiles");
}
