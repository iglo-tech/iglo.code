import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { RepositoryIdentityLocator } from "./environment.ts";

const encodeLocator = Schema.encodeUnknownSync(RepositoryIdentityLocator);
const decodeLocator = Schema.decodeUnknownSync(RepositoryIdentityLocator);

describe("RepositoryIdentityLocator", () => {
  it.each([" ", "contrib "])("keeps Git remote name %j intact", (remoteName) => {
    const locator = { source: "git-remote", remoteName, remoteUrl: "https://github.com/a/b.git" };
    expect(encodeLocator(locator)).toEqual(locator);
    expect(decodeLocator(locator)).toEqual(locator);
  });
});
