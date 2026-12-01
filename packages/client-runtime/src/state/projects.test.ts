import { describe, expect, it } from "vite-plus/test";

import {
  inferProjectTitleFromPath,
  isScratchProject,
  isScratchProjectOrDefault,
  resolveProjectPathForDispatch,
} from "./projects.ts";

describe("isScratchProjectOrDefault", () => {
  const scratchIcon = { kind: "lucide", name: "message-square-dashed", color: "gray" };

  it("recognises a No project by its folder and icon while the scratch root is unknown", () => {
    const project = { workspaceRoot: "/Users/me/.iglo.code/scratch", projectIcon: scratchIcon };
    expect(isScratchProjectOrDefault(project, undefined)).toBe(true);
    expect(isScratchProjectOrDefault(project, null)).toBe(true);
  });

  it("trusts a known scratch root over the folder name", () => {
    const project = { workspaceRoot: "/work/scratch", projectIcon: scratchIcon };
    expect(isScratchProjectOrDefault(project, "/home/me/.iglo.code/scratch")).toBe(false);
  });

  it("leaves other folders named scratch alone", () => {
    expect(
      isScratchProjectOrDefault(
        { workspaceRoot: "/work/scratch", projectIcon: { kind: "emoji" } },
        undefined,
      ),
    ).toBe(false);
  });
});

describe("isScratchProject", () => {
  it.each([null, undefined])(
    "recognises a loaded scratch project when its environment offers no available root (%s)",
    (scratchWorkspaceRoot) => {
      const project = { workspaceRoot: "/remote/scratch", isScratch: true as const };

      expect(isScratchProject(project, scratchWorkspaceRoot)).toBe(true);
    },
  );
});

describe("resolveProjectPathForDispatch", () => {
  it("keeps literal backslashes in relative POSIX project paths", () => {
    expect(resolveProjectPathForDispatch("./docs\\archive", "/workspace/app")).toBe(
      "/workspace/app/docs\\archive",
    );
    expect(resolveProjectPathForDispatch("./docs\\archive/../other", "/workspace/app")).toBe(
      "/workspace/app/other",
    );
  });

  it("splits relative paths on both slashes and backslashes for Windows bases", () => {
    expect(resolveProjectPathForDispatch("..\\sibling\\sub", "C:\\workspace\\app")).toBe(
      "C:\\workspace\\sibling\\sub",
    );
    expect(resolveProjectPathForDispatch("./docs/archive", "\\\\server\\share\\app")).toBe(
      "\\\\server\\share\\app\\docs\\archive",
    );
  });

  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null);
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null)).toBe("C:\\Users\\me");
    expect(resolveProjectPathForDispatch("//server/share/app/..", null)).toBe("//server/share");
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null)).toBe("/home/other");
  });
});
