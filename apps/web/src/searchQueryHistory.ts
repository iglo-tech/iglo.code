import { rememberSearchQuery } from "@t3tools/client-runtime/search-query-history";

import { saveSharedPreference } from "./hooks/useSettings";

export const rememberSearch = (query: string) =>
  void saveSharedPreference("threadSearchHistory", (current) =>
    rememberSearchQuery(current, query),
  );
export const clearSearchHistory = () => void saveSharedPreference("threadSearchHistory", []);
