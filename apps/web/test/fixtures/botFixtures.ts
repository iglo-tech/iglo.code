import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotCardRecord, BotRecord } from "@t3tools/contracts/bots";
const dates = { createdAt: 0, updatedAt: 0 };
export const bot: BotRecord = {
  id: "release",
  name: "Release desk",
  slug: "release",
  archived: false,
  models: null,
  brief: "",
  memoryPath: null,
  defaultEnvironmentId: null,
  projectRepo: "acme/studio",
  ...dates,
};
export function card(id: string, patch: Partial<BotCardRecord> = {}): BotCardRecord {
  return {
    ...dates,
    id,
    botId: bot.id,
    kind: "decision",
    title: "Choose a rollout strategy",
    body: "All checks passed for **Studio 2.4**. How should we release it?",
    selectionMode: "single",
    status: "open",
    answer: null,
    dedupeKey: null,
    enrichments: [],
    items: [
      {
        id: "pilot",
        kind: "option",
        label: "Gradual rollout",
        description: "Start with 10% of accounts and monitor errors.",
        recommended: true,
      },
      {
        id: "all",
        kind: "option",
        label: "Everyone",
        description: "Enable the release for all accounts at once.",
      },
      { id: "note", kind: "point", label: "The rollback window is 24 hours." },
    ],
    threadId: ThreadId.make("thread"),
    environmentId: EnvironmentId.make("local"),
    ...patch,
  };
}
