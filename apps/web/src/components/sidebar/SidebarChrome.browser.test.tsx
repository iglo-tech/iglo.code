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

const LABELS = ["Settings", "Pull requests", "Issues", "Fleet", "Usage"];

describe("SidebarChromeFooter", () => {
  it.each([
    ["/usage", ["Usage"]],
    ["/fleet", ["Fleet"]],
    ["/settings/general", ["Settings"]],
    ["/projects/some-project", []],
    ["/environment-one/thread-one", []],
  ])("keeps every view button on %s and marks only its view current", async (path, current) => {
    await using screen = await render(
      <SidebarProvider defaultOpen>
        <SidebarChromeFooter />
      </SidebarProvider>,
      { router: path },
    );

    const marked = LABELS.filter(
      (label) =>
        screen.getByRole("button", { name: label, exact: true }).element().ariaCurrent === "page",
    );

    expect(marked).toEqual(current);
  });
});
