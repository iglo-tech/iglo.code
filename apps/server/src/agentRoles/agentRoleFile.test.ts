import { assert, describe, it } from "@effect/vitest";

import {
  agentRoleScopeAllows,
  composeAgentRoleInstructions,
  parseAgentRoleFile,
  type ParsedAgentRole,
} from "./agentRoleFile.ts";

const home = "/home/me";
const file = "/home/me/roles/reviewer.md";
const body = "Review pull requests.\n\n## Closing a round\n\nWrite the summary to the registry.";
const roleText = (frontmatter: string, roleBody = body) =>
  `---\n${frontmatter}\n---\n${roleBody}\n`;
const validFrontmatter = [
  "name: reviewer",
  "description: Reviews pull requests in the web app.",
  "scope: [project-1, ~/work/site]",
  "allowed: [comment on pull requests]",
  "consults: researcher",
  "schedule: 0 9 * * 1-5",
  "registry: ../registry/reviewer.md",
].join("\n");

const parseRole = (text: string) => parseAgentRoleFile({ file, text, homeDirectory: home });
const failureOf = (text: string) => {
  const result = parseRole(text);
  assert.isFalse(result.ok);
  return result.ok ? "" : result.message;
};
const withField = (key: string, value: string | null) =>
  roleText(
    validFrontmatter
      .split("\n")
      .filter((line) => !line.startsWith(`${key}:`))
      .concat(value === null ? [] : [`${key}: ${value}`])
      .join("\n"),
  );

describe("parseAgentRoleFile", () => {
  it("reads every field of a valid role", () => {
    const result = parseRole(roleText(validFrontmatter));
    assert.isTrue(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.role.summary, {
      name: "reviewer",
      description: "Reviews pull requests in the web app.",
      scope: ["project-1", "~/work/site"],
      allowed: ["comment on pull requests"],
      consults: ["researcher"],
      schedule: "0 9 * * 1-5",
      registry: "/home/me/registry/reviewer.md",
      file,
    });
    assert.strictEqual(result.role.roundClosingHeading, "Closing a round");
    assert.strictEqual(result.role.body, body);
  });

  it("accepts an empty allowed list and no consults or schedule", () => {
    const text = withField("consults", null)
      .replace("allowed: [comment on pull requests]", "allowed: []")
      .replace("schedule: 0 9 * * 1-5\n", "");
    const result = parseRole(text);
    assert.isTrue(result.ok);
    if (!result.ok) return;
    assert.deepEqual(result.role.summary.allowed, []);
    assert.deepEqual(result.role.summary.consults, []);
    assert.isNull(result.role.summary.schedule);
  });

  it.each([
    ["no frontmatter", body, "Missing YAML frontmatter"],
    ["broken YAML", roleText("name: [reviewer"), "Invalid YAML frontmatter"],
    ["an unquoted star scope", withField("scope", "*"), 'scope: "*"'],
    ["an unknown key", withField("model", "opus"), "Unknown frontmatter key: model"],
    ["a bad name", withField("name", "Reviewer"), "`name` is required"],
    ["a name unlike the file", withField("name", "writer"), "file is reviewer.md"],
    ["no description", withField("description", null), "`description` is required"],
    ["no scope", withField("scope", "[]"), "`scope` is required"],
    ["no allowed", withField("allowed", null), "`allowed` is required"],
    ["an allowed map", withField("allowed", "{ a: 1 }"), "`allowed` must be"],
    ["a bad schedule", withField("schedule", "every day"), "not a valid cron expression"],
    ["no registry", withField("registry", null), "`registry` is required"],
    ["an empty body", roleText(validFrontmatter, ""), "role body is empty"],
    [
      "no round-closing procedure",
      roleText(validFrontmatter, "Review pull requests."),
      "round-closing procedure",
    ],
  ])("refuses %s with a clear reason", (_label, text, expected) => {
    assert.include(failureOf(text), expected);
  });
});

it("reports a YAML error by position without quoting the file", () => {
  const message = failureOf(roleText(`${validFrontmatter}\nnotes: [private-value-42`));
  assert.match(message, /^Invalid YAML frontmatter: .*line \d+/);
  assert.notInclude(message, "private-value-42");
});

describe("agentRoleScopeAllows", () => {
  const project = { id: "project-1", workspaceRoot: "/home/me/work/site/app" };

  it("matches `*`, the project id, and a folder holding the project", () => {
    assert.isTrue(agentRoleScopeAllows(["*"], project, home));
    assert.isTrue(agentRoleScopeAllows(["project-1"], project, home));
    assert.isTrue(agentRoleScopeAllows(["~/work/site/"], project, home));
    assert.isTrue(agentRoleScopeAllows(["/home/me/work/site/app"], project, home));
    assert.isTrue(agentRoleScopeAllows(["/"], project, home));
  });

  it("refuses titles, other projects, and sibling folders that share a prefix", () => {
    assert.isFalse(agentRoleScopeAllows(["iglo.code"], project, home));
    assert.isFalse(agentRoleScopeAllows(["other"], project, home));
    assert.isFalse(agentRoleScopeAllows(["~/work/si"], project, home));
    assert.isFalse(agentRoleScopeAllows(["/home/me/work/site/app2"], project, home));
    assert.isFalse(agentRoleScopeAllows(["/home/me/work/site/app/nested"], project, home));
  });
});

describe("composeAgentRoleInstructions", () => {
  const parsed = (text: string): ParsedAgentRole => {
    const result = parseRole(text);
    if (!result.ok) throw new Error(result.message);
    return result.role;
  };

  it("orders the layering rule, profile, role metadata, then the role body", () => {
    const text = composeAgentRoleInstructions({
      role: parsed(roleText(validFrontmatter)),
      profile: "I prefer short answers.",
    });
    const order = [
      '<agent_role name="reviewer">',
      "Instruction layers, in order: the user profile, the project's AGENTS.md",
      "<user_profile>\nI prefer short answers.\n</user_profile>",
      "Role: reviewer. Reviews pull requests in the web app.",
      "Scope: project-1; ~/work/site. Work only there.",
      "Allowed without asking: comment on pull requests.",
      "May consult: researcher.",
      "Registry: /home/me/registry/reviewer.md.",
      "Keep it under 8 KB.",
      "Schedule: `0 9 * * 1-5`, for reference only.",
      'Close every round with the procedure under "Closing a round" below.',
      `<role_instructions>\n${body}\n</role_instructions>`,
      "</agent_role>",
    ].map((part) => text.indexOf(part));
    assert.notInclude(order, -1);
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.include(
      text,
      "A later layer only narrows what an earlier one allows and never widens it",
    );
    assert.include(text, "Nothing here raises this thread's runtime mode or approval settings.");
  });

  it("asks before every outward action when nothing is allowed, and omits a missing profile", () => {
    const text = composeAgentRoleInstructions({
      role: parsed(withField("allowed", "[]")),
      profile: null,
    });
    assert.include(text, "Allowed without asking: nothing.");
    assert.notInclude(text, "<user_profile>");
  });
});
