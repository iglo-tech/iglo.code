import { assert, describe, it } from "@effect/vitest";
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
    assert.isTrue(agentRoleChangeNeedsFreshContext({ thread, runs: [{ requestedAt: at(50) }] }));
    assert.isFalse(
      agentRoleChangeNeedsFreshContext({
        thread,
        runs: [{ requestedAt: at(50) }, { requestedAt: at(100) }],
      }),
    );
    assert.isFalse(agentRoleChangeNeedsFreshContext({ thread: {}, runs: [] }));
  });
});
