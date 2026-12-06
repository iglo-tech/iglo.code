import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_MEMORY_INSTRUCTIONS,
  T3_CODE_MEMORY_INSTRUCTIONS_DEFERRED,
  T3_CODE_MEMORY_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    const device = new Set(["device"]);
    assert.include(t3OrchestrationSystemPrompt(true, device), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, new Set()), "## iglo.code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, device));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## iglo.code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## iglo.code devices",
    );
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("T3 memory instructions", () => {
  const memoryText = "call `memory_search`";

  it("reach system-prompt and per-prompt providers only with the memory capability", () => {
    assert.include(
      t3OrchestrationSystemPrompt(true, new Set(["memory"])),
      T3_CODE_MEMORY_INSTRUCTIONS,
    );
    assert.notInclude(t3OrchestrationSystemPrompt(true, new Set(["device"])), memoryText);
    assert.isUndefined(t3OrchestrationSystemPrompt(false, new Set(["memory"])));

    const run = (input: {
      readonly hasMemoryTools: boolean;
      readonly orchestrationDelivered: boolean;
      readonly memoryInstructionsDelivered?: boolean;
    }) =>
      t3OrchestrationPrompt({
        prompt: "Which port does dev use?",
        hasT3Mcp: true,
        hasDeviceTools: false,
        deviceInstructionsDelivered: false,
        ...input,
      });
    assert.include(
      run({ hasMemoryTools: true, orchestrationDelivered: false }),
      T3_CODE_MEMORY_INSTRUCTIONS,
    );
    assert.notInclude(run({ hasMemoryTools: false, orchestrationDelivered: false }), memoryText);
    // Memory turned on mid-conversation: only its section follows.
    const later = run({ hasMemoryTools: true, orchestrationDelivered: true });
    assert.include(later, T3_CODE_MEMORY_INSTRUCTIONS);
    assert.notInclude(later, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(
      run({
        hasMemoryTools: true,
        orchestrationDelivered: true,
        memoryInstructionsDelivered: true,
      }),
      "Which port does dev use?",
    );
  });

  it("reach ACP agents when memory turns on, with the proxy route where tools are deferred", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), memoryText);
    const withMemory = t3AcpPromptWithInstructions({
      prompt: "Hi.",
      state: { ...state, hasMemoryTools: true },
      previousState: state,
    });
    assert.include(withMemory, T3_CODE_MEMORY_INSTRUCTIONS);
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: { ...state, hasMemoryTools: true, toolExposure: "deferred-proxy" },
      }),
      "Run them with `tool_call`",
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: { ...state, hasMemoryTools: true, toolExposure: "deferred" },
      }),
      "Load the memory tools with `tool_search`.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: { ...state, hasT3Mcp: false, hasMemoryTools: true },
      }),
      memoryText,
    );
  });

  it("keep every variant of the memory section within 450 bytes", () => {
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    for (const text of [
      T3_CODE_MEMORY_INSTRUCTIONS,
      T3_CODE_MEMORY_INSTRUCTIONS_DEFERRED,
      T3_CODE_MEMORY_INSTRUCTIONS_WITH_TOOL_SEARCH,
      t3AcpPromptWithInstructions({
        prompt: "",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasMemoryTools: true,
          toolExposure: "deferred-proxy",
        },
      }).match(/Memory: .*/)?.[0] ?? "",
    ]) {
      assert.isAbove(bytes(text), 0);
      assert.isAtMost(bytes(text), 450);
    }
  });
});
