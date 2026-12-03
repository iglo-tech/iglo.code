import { assert, describe, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { v1ReadOnlyRefusal } from "./forkReadOnly.ts";
import { sessionRules } from "./v2/adapter.ts";

// The policy the server's RuntimePolicy gives a read-only (consultation) thread.
const readOnlyPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/project",
  readOnly: true,
  approvalPolicy: "never",
  sandboxPolicy: {
    type: "readOnly",
    access: { type: "restricted", includePlatformDefaults: true, readableRoots: [] },
    networkAccess: false,
  },
});

const lastMatch = <Rule>(
  rules: ReadonlyArray<Rule>,
  matches: (rule: Rule) => boolean,
): Rule | undefined => rules.findLast(matches);

// OpenCode matches actions and resources as `*` wildcards.
const wildcard = (pattern: string, value: string): boolean => {
  const [first = "", ...rest] = pattern.split("*");
  if (rest.length === 0) return pattern === value;
  if (!value.startsWith(first)) return false;
  let position = first.length;
  for (const [index, part] of rest.entries()) {
    if (index === rest.length - 1) {
      return value.length - part.length >= position && value.endsWith(part);
    }
    const found = value.indexOf(part, position);
    if (found < 0) return false;
    position = found + part.length;
  }
  return true;
};

describe("OpenCode read-only threads", () => {
  it("v1 refuses a read-only turn, since it cannot keep its own MCP servers off", () => {
    assert.match(v1ReadOnlyRefusal(readOnlyPolicy) ?? "", /OpenCode 2/);
    assert.isUndefined(v1ReadOnlyRefusal({}));
  });

  it("v2 allows only reads and iglo.code's MCP server, after the thread's saved grants", () => {
    const grants = [
      { action: "edit", resource: "*", effect: "allow" as const },
      { action: "webfetch", resource: "*", effect: "allow" as const },
    ];
    const rules = sessionRules(readOnlyPolicy, [], grants, "iglo-code-0123456789abcdef", {
      mcpServers: [],
      staleMcpServers: [],
      disabledSkills: [],
    });
    const effect = (action: string, resource = "src/index.ts") =>
      lastMatch(rules, (rule) => wildcard(rule.action, action) && wildcard(rule.resource, resource))
        ?.effect;
    for (const action of ["edit", "shell", "task", "webfetch", "websearch", "question"]) {
      assert.equal(effect(action), "deny", action);
    }
    assert.equal(effect("external_directory", "/home/user/.ssh/id_ed25519"), "deny");
    // A server from opencode.json is denied; this thread's iglo.code server is allowed.
    assert.equal(effect("github_create_issue"), "deny");
    assert.equal(effect("iglo-code-0123456789abcdef_task_status"), "allow");
    assert.equal(effect("read"), "allow");
    assert.equal(effect("read", ".env"), "deny");
    assert.equal(effect("grep"), "allow");
  });

  it("v2 leaves a writable thread's rules as they were", () => {
    const rules = sessionRules(
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        cwd: "/project",
      }),
      [],
      [],
      null,
      { mcpServers: [], staleMcpServers: [], disabledSkills: [] },
    );
    assert.equal(lastMatch(rules, (rule) => rule.action === "edit")?.effect, "allow");
    assert.equal(lastMatch(rules, (rule) => rule.action === "shell")?.effect, "ask");
  });
});
