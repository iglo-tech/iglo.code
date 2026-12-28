import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { deriveBotSlug, projectRepoFor } from "./botConfig.logic";

it("derives a valid Fleet slug with a stable fallback for non-Latin names", () => {
  expect(deriveBotSlug("  Déploy & Review! ")).toBe("deploy-review");
  expect(deriveBotSlug("测试", "a123")).toBe("bot-a123");
  expect(deriveBotSlug("a".repeat(62) + " processing")).toBe("a".repeat(62));
});
it("matches project references supported by worker launch", () => {
  const id = ProjectId.make("studio");
  expect(projectRepoFor({ workspaceRoot: "/repo", id })).toBe("/repo");
  expect(projectRepoFor({ workspaceRoot: "", id })).toBe(id);
});
