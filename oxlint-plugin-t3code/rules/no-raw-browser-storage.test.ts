import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-browser-storage");

describe("t3code/no-raw-browser-storage", () => {
  rule.valid(
    "allows the registered accessors and unrelated names",
    `
      import { browserLocalStorage, storageKey } from "~/browserStorage";
      export const read = () => browserLocalStorage().getItem("t3code:theme");
      export const store = persist(() => ({}), { name: storageKey("t3code:theme") });
      export const count = (caches: Map<string, string>) => caches.size;
    `,
  );

  for (const [name, code] of [
    ["window.localStorage", `window.localStorage.setItem("new", "1");`],
    ["a bare global", `export const value = localStorage.getItem("new");`],
    ["a computed name", `window["sessionStorage"].setItem("new", "1");`],
    ["a cast global object", `(globalThis as any).localStorage.setItem("new", "1");`],
    ["a nested global object", `window.self.localStorage.setItem("new", "1");`],
    ["an alias of window", `const page = window; page.localStorage.setItem("new", "1");`],
    [
      "a destructured parameter",
      `export const clear = ({ localStorage: store }: Window) => store.clear();`,
    ],
    ["destructuring", `const { localStorage: storage } = window; storage.clear();`],
    ["IndexedDB", `indexedDB.open("new");`],
    ["cookies", `document.cookie = "new=1";`],
    ["an unregistered persisted store", `persist(() => ({}), { name: "new" });`],
    ["a cast that hides the key", `read("new" as BrowserStorageKey);`],
  ] as const) {
    rule.invalid(`reports ${name}`, code);
  }
});
