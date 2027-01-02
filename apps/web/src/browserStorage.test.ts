import { expect, it } from "vite-plus/test";

import html from "../index.html?raw";
import { BROWSER_STORAGE } from "./browserStorage";

// The linter does not read the page itself, which runs before any module loads.
it("registers every storage key that index.html reads", () => {
  const keys = [
    ...(html.match(/(?<=["'`])(?:t3code|iglo-code|t3)[:.][\w:.-]+/g) ?? []),
    ...(html.match(/(?<=(?:get|set|remove)Item\(\s*["'`])[^"'`]+/g) ?? []),
  ];
  expect(keys).toContain("t3code:theme");
  for (const key of keys) {
    expect(
      BROWSER_STORAGE,
      `"${key}" is read in index.html. Add it to BROWSER_STORAGE in apps/web/src/browserStorage.ts.`,
    ).toHaveProperty([key]);
  }
});
