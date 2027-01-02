import { CommandId, MessageId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotAttachment, BotRecord, BotRunResume, BotTarget } from "@t3tools/contracts/bots";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import type { BotReplyTo } from "@t3tools/contracts/composerContext";
import { BOT_BRIEF_MAX_LENGTH } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpThreadReadPage,
  OrchestratorMcpThreadSendResult,
} from "@t3tools/contracts/orchestratorMcp";
import { imageMimeTypeFromBytes, isSvgAttachment } from "@t3tools/shared/image";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpClient from "effect/http/HttpClient";
import { resolveAttachmentPath } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { AttachmentToolkit, MAX_MCP_ATTACHMENTS } from "../mcp/toolkits/attachment/tools.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import {
  attachmentIsPendingUpload,
  validateAttachmentLimits,
} from "../orchestration-v2/AttachmentClaims.ts";
import { RETRY_PROMPT } from "../orchestration-v2/stuckWork.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { makeAttachmentSender } from "../orchestration-v2/ThreadMessageIntake.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { uploadPeerAttachment } from "../peer/uploadPeerAttachment.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectService } from "../project/ProjectService.ts";
import type { DocumentText } from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { resumeStuckRun } from "./resumeStuckRun.ts";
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
    botResume?: BotRunResume,
  ) {
    if (links.disabled !== undefined) return yield* failure(links.disabled);

    return yield* peer.call({
      environmentId,
      tool,
      arguments: args,
      ...(botReplyTo && { botReplyTo }),
      ...(botResume && { botResume }),
      limits: { runtimeMode: "full-access", interactionMode: "default" },
      success,
    });
  });

const makeResume = Effect.fn("BotThreads.makeResume")(function* (
  local: EnvironmentId,
  remote: ReturnType<typeof makeRemote>,
) {
  const context = yield* Effect.context<ThreadManagementService | SecureRandom.SecureRandom>();
  const { retryPreparation } = yield* ThreadLaunchService;
  return Effect.fn("BotThreads.resume")(
    function* ({ environmentId, threadId }: BotTarget, resume: BotRunResume) {
      if (environmentId === local) return yield* resumeStuckRun(threadId, resume, retryPreparation);
      // A peer from before retries reads only the message, which continues the work too.
      return yield* remote(
        environmentId,
        "thread_send",
        { threadId, message: RETRY_PROMPT },
        OrchestratorMcpThreadSendResult,
        undefined,
        resume,
      );
    },
    Effect.asVoid,
    Effect.provideContext(context),
    Effect.mapError((error) => failure(error.message)),
  );
});

export const makeSend = Effect.fn("BotThreads.makeSend")(function* (
  local: EnvironmentId,
  remote: ReturnType<typeof makeRemote>,
) {
  const links = yield* PeerLinks;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const sendToThread = yield* makeAttachmentSender;
  const intakeContext = yield* Effect.context<
    ThreadManagementService | FileSystem.FileSystem | ServerConfig | DocumentText
  >();
  const { attachmentsDir } = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const http = yield* HttpClient.HttpClient;
  const upload = Effect.fn("BotThreads.upload")(function* (
    environmentId: EnvironmentId,
    attachment: BotAttachment,
  ) {
    const normalized: BotAttachment =
      attachment.type === "file" && isSvgAttachment(attachment) && !/\.svg$/i.test(attachment.name)
        ? {
            ...attachment,
            name: `${attachment.name}.svg`,
            mimeType: attachment.mimeType.toLowerCase(),
          }
        : { ...attachment, mimeType: attachment.mimeType.toLowerCase() };
    if (normalized.type === "file" && normalized.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
      return yield* failure("Linked environments accept files up to 50 MiB.");
    const path = resolveAttachmentPath({ attachmentsDir, attachment: normalized });
    if (!path) return yield* failure("Invalid attachment.");
    const missing = () => failure("Attachment upload not found. Attach it again.");
    const info = yield* fs.stat(path).pipe(Effect.mapError(missing));
    if (Number(info.size) !== normalized.sizeBytes)
      return yield* failure("Attachment size does not match the upload.");
    const bytes = yield* fs.readFile(path).pipe(Effect.mapError(missing));
    if (normalized.type === "image" && imageMimeTypeFromBytes(bytes) !== normalized.mimeType)
      return yield* failure("Invalid image type.");
    const { type, name, mimeType, sizeBytes } = normalized;
    const prepared = yield* remote(
      environmentId,
      "attachment_prepare_upload",
      { upload: { type, name, mimeType, sizeBytes } },
      AttachmentToolkit.tools.attachment_prepare_upload.successSchema,
    );
    const { url } = yield* links.resolve(environmentId);
    yield* uploadPeerAttachment(http, url, prepared.relativeUrl, bytes, mimeType);
    return {
      type,
      name,
      mimeType,
      sizeBytes,
      id: prepared.attachmentId,
      ...(normalized.type === "file" && normalized.source ? { source: normalized.source } : {}),
    };
  });
  return Effect.fn("BotThreads.send")(
    function* (
      { environmentId, threadId }: BotTarget,
      text: string,
      botReplyTo?: BotReplyTo,
      attachments: readonly BotAttachment[] = [],
    ) {
      yield* validateAttachmentLimits(attachments);
      if (!attachments.every(attachmentIsPendingUpload))
        return yield* failure("Attach files from pending uploads only.");
      if (environmentId !== local && attachments.length) {
        if (attachments.length > MAX_MCP_ATTACHMENTS)
          return yield* failure(
            `Linked environments accept up to ${MAX_MCP_ATTACHMENTS} attachments per message.`,
          );
        const uploaded = yield* Effect.forEach(attachments, (attachment) =>
          upload(environmentId, attachment),
        );
        yield* remote(
          environmentId,
          "thread_send_attachments",
          { threadId, message: text, attachments: uploaded },
          AttachmentToolkit.tools.thread_send_attachments.successSchema,
          botReplyTo,
        );
        return;
      }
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
      yield* sendToThread({
        retryable: false,
        projectId: thread.projectId,
        threadId,
        commandId: CommandId.make(yield* random.uuidV4()),
        messageId: MessageId.make(yield* random.uuidV4()),
        ...(botReplyTo && { botReplyTo }),
        text,
        attachments,
        mode: "auto",
        createdBy: "user",
        creationSource: "server",
      }).pipe(Effect.provide(intakeContext));
    },
    Effect.asVoid,
    Effect.mapError((error) => failure(error.message)),
  );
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
  const send = yield* makeSend(local, remote);
  const resume = yield* makeResume(local, remote);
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
  return { launch, send, resume, recent };
});
export type BotThreads = Effect.Success<typeof make>;
