import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";

export function deriveBotSlug(name: string, fallbackId = "bot") {
  const clean = (value: string) =>
    value
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 63)
      .replace(/^-|-$/g, "");
  return clean(name) || clean("bot-" + fallbackId);
}

export function projectRepoFor(
  group: Pick<SidebarProjectSnapshot, "repositoryIdentity" | "workspaceRoot" | "id">,
) {
  return group.repositoryIdentity?.canonicalKey || group.workspaceRoot || group.id;
}
