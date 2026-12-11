// oxlint-disable effecttsgo/node-builtin-import -- Pi extensions run outside Effect; this runs the shipped hooks.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";

import {
  PI_T3_MCP_EXTENSION_SOURCE,
  T3_MCP_BEARER_ENV,
  T3_MCP_URL_ENV,
  T3_PI_BOT_INSTRUCTIONS_ENV,
} from "./mcpExtensionSource.ts";
import { buildPiRpcLaunch } from "./mcpInjection.ts";

type AgentStartEvent = {
  systemPrompt: string;
  systemPromptOptions?: { sections?: Record<string, string> };
};
type AgentStartHook = (
  event: AgentStartEvent,
  ctx: unknown,
) => Promise<{ systemPrompt: string } | undefined> | { systemPrompt: string } | undefined;

const ctx = { cwd: "/repo", isProjectTrusted: () => true, ui: { notify: assert.fail } };
const bot = "<bot>\nBOT-BRIEF\n</bot>";
const withMcp = { [T3_MCP_URL_ENV]: "http://fixture.invalid/mcp", [T3_MCP_BEARER_ENV]: "token" };

/** Runs every before_agent_start hook the extension registers, the way Pi chains them. */
async function startTurn(env: Record<string, string>, event: AgentStartEvent) {
  const hooks: Array<AgentStartHook> = [];
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env, argv: [] },
    Buffer,
    NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: AgentStartHook) => {
        if (name === "before_agent_start") hooks.push(handler);
      },
      registerCommand: () => {},
      registerTool: () => {},
      getCommands: () => [],
      getActiveTools: () => [],
      setActiveTools: () => {},
      getAllTools: () => [],
    },
  });
  let systemPrompt = event.systemPrompt;
  for (const hook of hooks) {
    const result = await hook({ ...event, systemPrompt }, ctx);
    if (result !== undefined) systemPrompt = result.systemPrompt;
  }
  return systemPrompt;
}

describe("Pi bot instruction delivery", () => {
  it.each([
    ["with iglo.code's tools", withMcp],
    ["without iglo.code's tools", {}],
  ])("appends the bot instructions to the system prompt on every turn %s", async (_label, env) => {
    for (const base of ["base", "base after compaction"]) {
      const prompt = await startTurn(
        { ...env, [T3_PI_BOT_INSTRUCTIONS_ENV]: bot },
        { systemPrompt: base },
      );
      assert.isTrue(prompt.startsWith(`${base}\n\n`));
      assert.isTrue(prompt.endsWith(`\n\n${bot}`));
    }
  });

  it("keeps the bot instructions out of the environment the agent's commands inherit", async () => {
    const env: Record<string, string> = { ...withMcp, [T3_PI_BOT_INSTRUCTIONS_ENV]: bot };
    const prompt = await startTurn(env, { systemPrompt: "base" });
    assert.isTrue(prompt.endsWith(`\n\n${bot}`));
    assert.notProperty(env, T3_PI_BOT_INSTRUCTIONS_ENV);
  });

  it("uses a prompt section on Pi builds that render them", async () => {
    const sections: Record<string, string> = {};
    await startTurn(
      { [T3_PI_BOT_INSTRUCTIONS_ENV]: bot },
      {
        systemPrompt: "base",
        systemPromptOptions: { sections },
      },
    );
    assert.strictEqual(sections.t3_code_bot, bot);
  });

  it("adds no bot block to a thread that is not a bot", async () => {
    assert.notInclude(await startTurn(withMcp, { systemPrompt: "base" }), "<bot>");
    assert.strictEqual(await startTurn({}, { systemPrompt: "base" }), "base");
  });

  it("passes only this thread's bot instructions to the Pi process", () => {
    const launch = (botInstructions?: string, disableExtensions?: boolean) =>
      buildPiRpcLaunch({
        launchArgs: [],
        environment: { PATH: "/usr/bin", [T3_PI_BOT_INSTRUCTIONS_ENV]: "inherited parent bot" },
        mcpSession: undefined,
        extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
        ...(botInstructions === undefined ? {} : { botInstructions }),
        ...(disableExtensions === undefined ? {} : { disableExtensions }),
      });
    assert.strictEqual(launch(bot).env[T3_PI_BOT_INSTRUCTIONS_ENV], bot);
    assert.isUndefined(launch().env[T3_PI_BOT_INSTRUCTIONS_ENV]);
    // Without iglo.code's extension nothing could read it.
    assert.isUndefined(launch(bot, true).env[T3_PI_BOT_INSTRUCTIONS_ENV]);
  });
});
