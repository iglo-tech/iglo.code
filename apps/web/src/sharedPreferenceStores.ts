import type { ClientSettings, ClientSettingsPatch } from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

import { useDiffPanelStore } from "./diffPanelStore";
import {
  onSharedPreferences,
  saveSharedPreference,
  startClientPreferencesSync,
} from "./hooks/useSettings";
import { refreshTheme } from "./hooks/useTheme";
import { nonDefaultPreferences } from "./legacyBrowserPreferences";
import {
  getStoredCustomThemes,
  replaceStoredCustomThemes,
  subscribeToCustomThemes,
} from "./themePalette";
import { adoptSharedProjectScope, keepTabProjectScope, useUiStateStore } from "./uiStateStore";

interface SharedStore<Key extends keyof ClientSettings> {
  readonly key: Key;
  readonly read: () => ClientSettings[Key];
  readonly write: (value: ClientSettings[Key]) => void;
  readonly subscribe: (onChange: () => void) => () => void;
}

const store = <Key extends keyof ClientSettings>(definition: SharedStore<Key>) => definition;

// Each store keeps its copy in the browser, so the first paint does not wait for a server.
const STORES = [
  store({
    key: "sidebarProjectOrder",
    read: () => useUiStateStore.getState().projectOrder,
    write: (projectOrder) => useUiStateStore.setState({ projectOrder: [...projectOrder] }),
    subscribe: useUiStateStore.subscribe,
  }),
  store({
    key: "sidebarProjectScopeKeys",
    read: () => useUiStateStore.getState().sidebarProjectScopeKeys,
    write: adoptSharedProjectScope,
    subscribe: useUiStateStore.subscribe,
  }),
  store({
    key: "lastPullRequestMergeMethod",
    read: () => useUiStateStore.getState().pullRequestMergeMethod,
    write: (pullRequestMergeMethod) => useUiStateStore.setState({ pullRequestMergeMethod }),
    subscribe: useUiStateStore.subscribe,
  }),
  store({
    key: "defaultAdvertisedEndpointKey",
    read: () => useUiStateStore.getState().defaultAdvertisedEndpointKey,
    write: (defaultAdvertisedEndpointKey) =>
      useUiStateStore.setState({ defaultAdvertisedEndpointKey }),
    subscribe: useUiStateStore.subscribe,
  }),
  store({
    key: "diffDefaultScope",
    read: () => useDiffPanelStore.getState().defaultScope,
    write: (scope) => useDiffPanelStore.getState().setDefaultScope(scope),
    subscribe: useDiffPanelStore.subscribe,
  }),
  store({
    key: "customThemes",
    read: getStoredCustomThemes,
    write: (themes) => {
      replaceStoredCustomThemes(themes);
      refreshTheme({ preservePreview: true });
    },
    subscribe: subscribeToCustomThemes,
  }),
];

const readStores = (): ClientSettingsPatch =>
  nonDefaultPreferences(Object.fromEntries(STORES.map(({ key, read }) => [key, read()])));

function link<Key extends keyof ClientSettings>({ key, read, write, subscribe }: SharedStore<Key>) {
  let known = read();
  const unsubscribe = subscribe(() => {
    const value = read();
    if (Equal.equals(value, known)) return;
    known = value;
    void saveSharedPreference(key, value);
  });
  const stop = onSharedPreferences((preferences) => {
    const shared = preferences[key] as ClientSettings[Key] | undefined;
    if (shared === undefined || Equal.equals(shared, read())) return;
    // Already known when the store reports it, so it is not saved back.
    known = shared;
    write(shared);
    known = read();
  });
  return () => {
    unsubscribe();
    stop();
  };
}

/** Keeps preferences that live in a store of their own the same on every device. */
export function startSharedPreferences(): () => void {
  const stops = [
    ...STORES.map((entry) => link(entry as SharedStore<keyof ClientSettings>)),
    onSharedPreferences(keepTabProjectScope),
  ];
  const stopSync = startClientPreferencesSync(readStores);
  return () => {
    stopSync();
    for (const stop of stops) stop();
  };
}
