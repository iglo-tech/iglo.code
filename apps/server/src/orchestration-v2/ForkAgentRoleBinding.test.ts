import { assert, describe, it } from "@effect/vitest";
import { MessageId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  agentRoleBindingUpdate,
  agentRoleChangeNeedsFreshContext,
} from "./ForkAgentRoleBinding.ts";

const at = (ms: number) => DateTime.makeUnsafe(ms);

describe("agent role binding updates", () => {
  it("marks a change on a thread with history so its next run starts fresh", () => {
    assert.deepEqual(agentRoleBindingUpdate({ agentRole: "writer" }, "reviewer", true, at(10)), {
      agentRole: "reviewer",
      agentRoleChangedAt: at(10),
    });
    assert.deepEqual(agentRoleBindingUpdate({}, "reviewer", false, at(10)), {
      agentRole: "reviewer",
    });
    assert.deepEqual(agentRoleBindingUpdate({ agentRole: "reviewer" }, null, true, at(10)), {
      agentRole: null,
      agentRoleChangedAt: at(10),
    });
    assert.isUndefined(agentRoleBindingUpdate({ agentRole: "reviewer" }, "reviewer", true, at(10)));
    assert.isUndefined(agentRoleBindingUpdate({}, null, true, at(10)));
  });

  it("asks for a fresh context only until a run starts after the change", () => {
    const thread = { agentRoleChangedAt: at(100) };
    const user = { id: MessageId.make("user"), role: "user", text: "Go on" } as const;
    const idle = {
      id: MessageId.make("idle"),
      role: "user",
      text: "/compact",
      idleCompaction: "beforeCacheExpires",
    } as const;
    const run = (requestedAt: number, userMessageId: MessageId) => ({
      requestedAt: at(requestedAt),
      userMessageId,
    });
    const needs = (runs: ReadonlyArray<ReturnType<typeof run>>) =>
      agentRoleChangeNeedsFreshContext({ thread, runs, messages: [user, idle] });
    assert.isTrue(needs([run(50, user.id)]));
    // An idle compaction after the change is not the fresh run.
    assert.isTrue(needs([run(50, user.id), run(100, idle.id)]));
    assert.isFalse(needs([run(50, user.id), run(100, user.id)]));
    assert.isFalse(agentRoleChangeNeedsFreshContext({ thread: {}, runs: [], messages: [] }));
  });
});
