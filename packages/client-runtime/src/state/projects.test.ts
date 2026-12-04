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
    expect(resolveProjectPathForDispatch("./docs\\archive", "/workspace/app", "Linux")).toBe(
      "/workspace/app/docs\\archive",
    );
    expect(
      resolveProjectPathForDispatch("./docs\\archive/../other", "/workspace/app", "Linux"),
    ).toBe("/workspace/app/other");
  });

  it("splits relative paths on both slashes and backslashes for Windows bases", () => {
    expect(resolveProjectPathForDispatch("..\\sibling\\sub", "C:\\workspace\\app", "Win32")).toBe(
      "C:\\workspace\\sibling\\sub",
    );
    expect(resolveProjectPathForDispatch("./docs/archive", "\\\\server\\share\\app", "Win32")).toBe(
      "\\\\server\\share\\app\\docs\\archive",
    );
  });

  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });

  it("collapses dot segments in a typed home path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("~/code/app/..", null, "Linux");
    expect(path).toBe("~/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("~/code/./app/../lib/", null, "Linux")).toBe("~/code/lib");
    expect(resolveProjectPathForDispatch("~/../shared", null, "Linux")).toBe("~/../shared");
  });

  it("names a Windows share-root project after its share", () => {
    expect(inferProjectTitleFromPath("\\\\server\\share")).toBe("share");
    expect(inferProjectTitleFromPath("\\\\server\\share\\")).toBe("share");
    expect(inferProjectTitleFromPath("\\\\server/share")).toBe("share");
    expect(inferProjectTitleFromPath("C:\\")).toBe("C:\\");
  });

  it("resolves double-slash paths from the POSIX root on POSIX and from the share on Windows", () => {
    expect(resolveProjectPathForDispatch("//tmp/scout-first/../scout-target", null, "linux")).toBe(
      "/tmp/scout-target",
    );
    expect(resolveProjectPathForDispatch("//server/share/../../other", null, "windows")).toBe(
      "//server/share/other",
    );
  });
});
