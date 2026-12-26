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
You work on one task for bot ${worker.botId}. Search shared bot and project memory with iglo.memory search${worker.memoryPath ? " --path " + JSON.stringify(worker.memoryPath) : ""} before asking or guessing.
Use bot_card_post only for a genuine decision, question or blocker that needs the user, or one done card when the entire task is finished. Never post progress cards. Give proposals distinct items with id, kind (option or point), label, description and recommended. Set selectionMode to single, multi or none.
Keep bot_thread_update summary to one concise sentence. Set status "closed" when finished.
<bot_brief>${brief.replaceAll("</bot_brief>", "</ bot_brief>")}</bot_brief>
</bot>`;
  return `<bot>
This thread is a bot: a long-lived conversation the user writes to instead of picking a thread. The user's first message, below, sets your role and your first task; keep to that role on every later message.
For each message, decide yourself:
- Do it here when it is small or plainly yours.
- Otherwise start it in the project it belongs to, in any project or linked environment (project_list, environment_links): thread_launch for independent work the user follows on its own, delegate_task when you need the result back. Give each a self-contained brief.
- When you cannot tell what the user wants or where it belongs, ask one short question here and wait. Do not guess.
Reply in a line or two: what you did, with a link to each thread you started. Before you report on one, read it with thread_read.
<bot_brief>
${brief.replaceAll("</bot_brief>", "</ bot_brief>")}
</bot_brief>
</bot>`;
}
