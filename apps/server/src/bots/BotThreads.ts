import { CommandId, MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotRecord, BotTarget } from "@t3tools/contracts/bots";
import type { BotReplyTo } from "@t3tools/contracts/composerContext";
import { BOT_BRIEF_MAX_LENGTH } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpThreadReadPage,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { failure } from "./WorkerdBotsClient.ts";

export const makeRemote = (
  peer: Pick<PeerMcpClient["Service"], "call">,
  links: Pick<PeerLinks["Service"], "disabled">,
) =>
  Effect.fn("BotThreads.remote")(function* <S extends Schema.Decoder<unknown>>(
    environmentId: EnvironmentId,
    tool: string,
    args: Record<string, unknown>,
    success: S,
    botReplyTo?: BotReplyTo,
  ) {
    if (links.disabled !== undefined) return yield* failure(links.disabled);

    return yield* peer.call({
      environmentId,
      tool,
      arguments: args,
      ...(botReplyTo && { botReplyTo }),
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      success,
    });
  });

export const make = Effect.gen(function* () {
  const local = yield* (yield* ServerEnvironment).getEnvironmentId;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const launcher = yield* ThreadLaunchService;
  const projects = yield* ProjectService;
  const folders = yield* ManagedProjectFolders;
  const registry = yield* ProviderRegistry;
  const settingsService = yield* ServerSettingsService;
  const peer = yield* PeerMcpClient;
  const links = yield* PeerLinks;
  const remote = makeRemote(peer, links);
  const findProject = Effect.fn("BotThreads.findProject")(function* (
    environmentId: EnvironmentId,
    repo: string,
  ) {
    let cursor: number | null = 0;
    do {
      const input: { cursor: number; limit: number } = { cursor, limit: 100 };
      const page =
        environmentId === local
          ? yield* projects.listPage(input)
          : yield* remote(
              environmentId,
              "project_list",
              input,
              ProjectToolkit.tools.project_list.successSchema,
            );
      const match = page.projects.find(
        (p) =>
          p.repositoryIdentity?.canonicalKey === repo ||
          p.workspaceRoot === repo ||
          p.id === repo ||
          p.repositoryIdentity?.canonicalKey.endsWith("/" + repo),
      );
      if (match) return match;
      cursor = page.nextCursor;
    } while (cursor !== null);
    return yield* failure("Bot project not found on the target environment.");
  });
  const launch = Effect.fn("BotThreads.launch")(
    function* (bot: BotRecord, title: string) {
      const environmentId = bot.defaultEnvironmentId ?? local;
      const project = bot.projectRepo
        ? yield* findProject(environmentId, bot.projectRepo)
        : undefined;
      const botWorker = {
        botId: bot.id,
        brief: bot.brief.slice(0, BOT_BRIEF_MAX_LENGTH),
        ...(bot.memoryPath ? { memoryPath: bot.memoryPath } : {}),
      };
      if (environmentId !== local) {
        const result = yield* remote(
          environmentId,
          "thread_launch",
          {
            title,
            botWorker,
            interactionMode: "default",
            ...(project
              ? { projectId: project.id, workspaceStrategy: { type: "root" } }
              : { scratch: true }),
            modelSelection: bot.models?.worker,
          },
          Schema.Struct({ threadId: ThreadId }),
        );
        return { environmentId, threadId: result.threadId };
      }
      const projectId = project?.id ?? (yield* folders.ensureScratchProject).projectId;
      const settings = resolveProjectSettings(
        yield* settingsService.getSettings,
        projectId,
        project,
      ).settings;
      const modelSelection =
        bot.models?.worker ??
        resolveNewThreadModelSelection({
          settings,
          projectId,
          providers: yield* registry.getProviders,
          defaultSelection: settings.defaultModelSelection,
          fallbackSelection: settings.fallbackModelSelection,
          now: yield* Clock.currentTimeMillis,
        }).selection;
      if (!modelSelection) return yield* failure("Configure a default worker model.");
      const { threadId } = yield* launcher.launch({
        projectId,
        title,
        titleRenamed: true,
        createdBy: "user",
        creationSource: "server",
        commandId: CommandId.make(yield* random.uuidV4()),
        modelSelection,
        runtimeMode: settings.defaultRuntimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        bot: botWorker,
      });
      return { environmentId, threadId };
    },
    Effect.mapError((error) => failure(error.message)),
  );
  const send = Effect.fn("BotThreads.send")(
    function* ({ environmentId, threadId }: BotTarget, text: string, botReplyTo?: BotReplyTo) {
      if (environmentId !== local) {
        yield* remote(
          environmentId,
          "thread_send",
          { threadId, message: text },
          OrchestratorMcpThreadSendResult,
          botReplyTo,
        );
        return;
      }
      const { thread } = yield* threads.getThreadRecords(threadId, []);
      yield* threads.sendToThread({
        projectId: thread.projectId,
        threadId,
        commandId: CommandId.make(yield* random.uuidV4()),
        messageId: MessageId.make(yield* random.uuidV4()),
        ...(botReplyTo && { botReplyTo }),
        text,
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "server",
      });
    },
    Effect.mapError((error) => failure(error.message)),
  );
  const recent = Effect.fn("BotThreads.recent")(
    function* ({ environmentId, threadId }: BotTarget) {
      if (environmentId !== local) {
        const page = yield* remote(
          environmentId,
          "thread_read",
          { threadId, view: "messages", limit: 12, beforePosition: Number.MAX_SAFE_INTEGER },
          OrchestratorMcpThreadReadPage,
        );
        return page.items.map(({ type, text }) => ({ role: type, text: text ?? "" }));
      }
      const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
        recentMessageLimit: 12,
      });
      return messages.map(({ role, text }) => ({ role, text }));
    },
    Effect.mapError((error) => failure(error.message)),
  );
  return { launch, send, recent };
});
export type BotThreads = Effect.Success<typeof make>;
