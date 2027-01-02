import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearLegacyBrowserPreferences,
  missingFromShared,
  readLegacyBrowserPreferences,
} from "./legacyBrowserPreferences";

const stored = new Map<string, string>();
const set = (values: Record<string, unknown>) => {
  for (const [key, value] of Object.entries(values)) stored.set(key, JSON.stringify(value));
};

beforeEach(() => {
  stored.clear();
  vi.stubGlobal("window", {
    localStorage: {
      get length() {
        return stored.size;
      },
      key: (index: number) => [...stored.keys()][index] ?? null,
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    },
  });
  return () => vi.unstubAllGlobals();
});

describe("older browser copies of a preference", () => {
  it("finds nothing in a clean browser", () => {
    expect(readLegacyBrowserPreferences()).toEqual({});
  });

  it("reads every old shape, then clears only what it read", () => {
    set({
      "t3code.diffHideTestFiles": true,
      "t3code:last-editor": "zed",
      "t3code:thread-search-history:v1": { state: { queries: ["fleet"] }, version: 0 },
      "t3code:last-invoked-script-by-project": { project: "dev" },
      "t3code:sidebar:settled-expanded": true,
      "t3code:sidebar:collapsed-groups": ["one", "snoozed:two"],
      "iglo-code:sidebar:bot-expanded:bot-1": false,
      "t3code:thread-details-expanded:v1:env:thread:issues": 1,
      't3code:thread-details:collapsed-limits:["env","codex"]': { weekly: true, daily: false },
      "t3code:codex-cli-notice-dismissals": { "env:codex": 42 },
      "t3code:version-mismatch-dismissals:v1": { keys: ["env:1.0.0:0.9.0"] },
      "t3:chatgpt-sharing-welcome:v1": ['["env","codex","me"]'],
      "t3code:dismissed-manual-update": "1.2.3",
      "t3code:fallback-notice-dismissed:env": "claude:later",
      "t3code:remote-open-hint-seen": true,
      "t3.pullRequests.savedViews": "unreadable",
      "t3code:preview-panel-width": 400,
    });
    expect(readLegacyBrowserPreferences()).toEqual({
      diffHideTestFiles: true,
      preferredEditor: "zed",
      threadSearchHistory: ["fleet"],
      lastInvokedScriptByProject: { project: "dev" },
      expandedSections: {
        settled: true,
        "group:one": false,
        "group:snoozed:two": false,
        "bot:bot-1": false,
        "thread:env:thread:issues": true,
        'limits:["env","codex"]:weekly': false,
        'limits:["env","codex"]:daily': true,
      },
      dismissedNotices: {
        "codex-cli:env:codex": 42,
        "version-mismatch:env:1.0.0:0.9.0": true,
        'chatgpt-sharing:["env","codex","me"]': true,
        "manual-update": "1.2.3",
        "fallback:env": "claude:later",
        "remote-open": true,
      },
    });
    clearLegacyBrowserPreferences();
    expect([...stored.keys()]).toEqual([
      "t3.pullRequests.savedViews",
      "t3code:preview-panel-width",
    ]);
  });
});

it("does not bring back entries of a shared collection that was emptied", () => {
  expect(
    missingFromShared(
      { issueSavedViews: [{ id: "old" }], threadSearchHistory: ["old"] },
      { issueSavedViews: [], threadSearchHistory: [] },
    ),
  ).toEqual({});
});

it("adds what only this browser has to a shared collection and keeps the shared entries", () => {
  expect(
    missingFromShared(
      {
        issueSavedViews: [{ id: "both", name: "mine" }, { id: "mine" }],
        expandedSections: { settled: true, working: false },
        dismissedNotices: { "remote-open": true },
        wordWrap: false,
      },
      {
        issueSavedViews: [{ id: "both", name: "shared" }],
        expandedSections: { settled: false },
        dismissedNotices: { "remote-open": true },
        wordWrap: true,
      },
    ),
  ).toEqual({
    issueSavedViews: [{ id: "both", name: "shared" }, { id: "mine" }],
    expandedSections: { settled: false, working: false },
  });
});
