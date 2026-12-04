import { describe, expect, it } from "vite-plus/test";

import {
  clampThreadSidebarWidth,
  resolveInitialThreadSidebarWidth,
  resolveThreadSidebarMaximumWidth,
  resolveThreadSidebarMinimumWidth,
  THREAD_SIDEBAR_MIN_WIDTH,
} from "./threadSidebarWidth";

function renderedWidth(sidebarWidth: number, viewportWidth: number): number {
  return clampThreadSidebarWidth(
    sidebarWidth,
    THREAD_SIDEBAR_MIN_WIDTH,
    resolveThreadSidebarMaximumWidth(viewportWidth),
  );
}

describe("thread sidebar width", () => {
  it("restores the stored width when the viewport widens after a narrow startup", () => {
    const sidebarWidth = resolveInitialThreadSidebarWidth(350);
    expect(renderedWidth(sidebarWidth, 840)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
    expect(renderedWidth(sidebarWidth, 1638)).toBe(350);
  });

  it("restores the default width when the viewport widens after a narrow startup", () => {
    const sidebarWidth = resolveInitialThreadSidebarWidth(null);
    expect(renderedWidth(sidebarWidth, 840)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
    expect(renderedWidth(sidebarWidth, 1638)).toBe(312);
  });

  it("keeps room for rem-sized content at a larger interface font", () => {
    expect(resolveThreadSidebarMinimumWidth(20)).toBe(330);
    expect(resolveThreadSidebarMinimumWidth(12)).toBe(THREAD_SIDEBAR_MIN_WIDTH);
  });
});
