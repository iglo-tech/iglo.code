import { assert, describe, it } from "@effect/vitest";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import { openCodePermissionRules } from "./adapter.ts";
import { sessionRules } from "./v2/adapter.ts";

// The policy the server's RuntimePolicy gives a read-only (consultation) thread.
const readOnlyPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "approval-required",
  interactionMode: "default",
  cwd: "/project",
  readOnly: true,
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
});

const lastMatch = <Rule>(
  rules: ReadonlyArray<Rule>,
  matches: (rule: Rule) => boolean,
): Rule | undefined => rules.findLast(matches);

describe("OpenCode read-only threads", () => {
  it("v1 denies edits, commands, and native tasks without asking", () => {
    const rules = openCodePermissionRules(readOnlyPolicy);
    const action = (permission: string) =>
      lastMatch(rules, (rule) => rule.permission === "*" || rule.permission === permission)?.action;
    assert.equal(action("edit"), "deny");
    assert.equal(action("bash"), "deny");
    assert.equal(action("task"), "deny");
    assert.equal(action("read"), "allow");
    assert.isFalse(rules.some((rule) => rule.action === "ask"));
  });

  it("v2 denies edits, commands, and native tasks after the thread's saved grants", () => {
    const grant = { action: "edit", resource: "*", effect: "allow" as const };
    const rules = sessionRules(readOnlyPolicy, [], [grant], null, {
      mcpServers: [],
      staleMcpServers: [],
      disabledSkills: [],
    });
    const effect = (action: string) =>
      lastMatch(rules, (rule) => rule.action === "*" || rule.action === action)?.effect;
    assert.equal(effect("edit"), "deny");
    assert.equal(effect("shell"), "deny");
    assert.equal(effect("task"), "deny");
    assert.equal(effect("external_directory"), "deny");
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
