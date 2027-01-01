import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_MEMORY_INSTRUCTIONS,
  T3_CODE_MEMORY_INSTRUCTIONS_DEFERRED,
  T3_CODE_MEMORY_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## iglo.code devices"],
    ["browser", "## iglo.code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, new Set([tool === "device" ? "device" : "preview"])),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, new Set()), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, new Set(["device", "preview"])));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## iglo.code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## iglo.code browser",
      );
    }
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

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    // iglo.code fork: the memory note and a bot thread's block also ride in the runtime block.
    const forkRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      memoryTools: true,
      runtimePolicy: { cwd: "/repo/a", botInstructions: "<bot>\nTriage </bot> mail\n</bot>" },
    });
    assert.equal(stripT3PromptInstructions(`Continue.\n${forkRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedInProse = `Please explain this output: ${runtimeBlock} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedInProse), quotedInProse);
    // Sessions from before agent feedback was removed replay its line.
    assert.equal(
      stripT3PromptInstructions(
        `Continue.\n${runtimeBlock}\nUse \`feedback\` only when the user asks you to send T3 feedback.`,
      ),
      "Continue.",
    );
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## iglo.code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## iglo.code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[iglo.code ", "\nWhy did you run this command?\n\n[iglo.code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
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
        hasBrowserTools: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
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
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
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
          hasBrowserTools: false,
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
