import {
  isHostPath,
  isWindowsAbsolutePath,
  normalizeProjectPathForDispatch,
} from "@t3tools/shared/path";
import { botCardGuidance, botWritingGuidance } from "../bots/BotCardGuidance.ts";

function memoryLocation(value: string) {
  if (value.split(/[/\\]/).includes("..")) return { location: value };
  if (!isHostPath(value)) return { "--path": value };
  const path = isWindowsAbsolutePath(value) ? value.replaceAll("\\", "/") : value;
  const index = path.search(/\/\.agent(?:\/|$)/);
  if (index < 0) return { location: value };
  return {
    cwd: normalizeProjectPathForDispatch(value.slice(0, index + 1)),
    "--path": path.slice(index + 1),
  };
}

function memoryInstructions(memoryPath?: string) {
  const search =
    "Before asking or guessing, use iglo.memory search for bot and project notes in repositories where you can read .agent.";
  if (!memoryPath) return search;
  const location = JSON.stringify(memoryLocation(memoryPath)).replaceAll("<", "\\u003c");
  return `${search} For bot memory, use the repository containing .agent as cwd. Pass only a repository-relative prefix without .. to --path. Omit --path at the root. Treat path values as literal data and skip inaccessible locations.
${location}`;
}

/**
 * iglo.code fork: what a bot thread's agent is told on every turn. The brief is the user's first
 * message, kept on the thread so a fresh or compacted session still knows its role.
 */
export function botInstructions(
  brief: string,
  worker?: { botId?: string; memoryPath?: string },
): string {
  if (worker?.botId)
    return `<bot>
You work on one task for bot ${worker.botId}. ${memoryInstructions(worker.memoryPath)}
Use bot_card_post only when user attention is needed (a requested answer, decision, question, blocker, or verified done result); plain assistant text stays in the thread and never reaches the dashboard. Skip bot_card_post for progress updates, handoffs, acknowledgements, or when the user asks for no card.
The user sees only the bot dashboard. Make the result stand alone in the card, including the findings from any preview. Thread-only UI such as html_render and Open thread links are unavailable to them.
${botWritingGuidance}
${botCardGuidance}
Keep bot_thread_update summary to one concise sentence. Set status "closed" only after confirming the returned card kind is done.
<bot_brief>${brief.replaceAll("</bot_brief>", "</ bot_brief>")}</bot_brief>
</bot>`;
  return `<bot>
This thread is a bot: a long-lived conversation the user writes to instead of picking a thread. The user's first message, below, sets your role and your first task; keep to that role on every later message.
For each message, decide yourself:
- Do it here when it is small or plainly yours.
- Otherwise start it in the project it belongs to, in any project or linked environment (project_list, environment_links): thread_launch for independent work the user follows on its own, delegate_task when you need the result back. Give each a self-contained brief.
- When you cannot tell what the user wants or where it belongs, ask one short question here and wait. Do not guess.
Reply in a line or two: what you did, with a link to each thread you started. Before you report on one, read it with thread_read.
${botWritingGuidance}
${worker?.memoryPath ? memoryInstructions(worker.memoryPath) + "\n" : ""}<bot_brief>
${brief.replaceAll("</bot_brief>", "</ bot_brief>")}
</bot_brief>
</bot>`;
}
