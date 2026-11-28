import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarChromeFooter } from "./SidebarChrome";

vi.mock("../../state/environments", () => ({
  useIssuesSupported: () => true,
  usePullRequestsSupported: () => true,
}));
vi.mock("../fleet/useHostHealth", () => ({ useFleetAvailable: () => true }));
vi.mock("./SidebarThreadUndoNotice", () => ({ SidebarThreadUndoNotice: () => null }));
vi.mock("./SidebarHostPressureWarning", () => ({ SidebarHostPressureWarning: () => null }));
vi.mock("./SidebarProviderUpdatePill", () => ({ SidebarProviderUpdatePill: () => null }));
vi.mock("./SidebarUpdatePill", () => ({
  SidebarUpdatePill: () => null,
  SidebarUpdateArchitectureWarning: () => null,
}));

describe("SidebarChromeFooter", () => {
  it("keeps every view button on a view and marks only that view current", async () => {
    await using screen = await render(
      <SidebarProvider defaultOpen>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: "/usage" },
    );

    const labels = ["Settings", "Pull requests", "Issues", "Fleet", "Usage"];
    const current = labels.filter(
      (label) =>
        screen.getByRole("button", { name: label, exact: true }).element().ariaCurrent === "page",
    );

    expect(current).toEqual(["Usage"]);
    expect(screen.container.textContent).not.toContain("Back");
  });
});
