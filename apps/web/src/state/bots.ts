import { useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  runEnvironmentRpcCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as B from "@t3tools/contracts/bots";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { msg, useMessages } from "gt-react";
import { toastManager } from "../components/ui/toast";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  startAttachmentUpload,
  readAttachmentUpload,
  retryAttachmentUpload,
  refreshExpiredAttachmentUploads,
  getUploadedAttachments,
} from "../lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "../lib/attachmentUploadState";
import { usePageBehindServer } from "./appRelease";
import { usePrimaryEnvironmentId } from "./environments";
import {
  formatEnvironmentQueryError,
  useEnvironmentQuery,
  useEnvironmentQueryData,
  useEnvironmentQueryRefresh,
} from "./query";
import { useEnvironmentSessionId } from "./session";
import { useAtomCommand } from "./use-atom-command";

export type BotComposerAttachment = ComposerImageAttachment | ComposerFileAttachment;
type AttachmentDraft<I> = Omit<I, "attachments"> & {
  attachments?: readonly BotComposerAttachment[];
};
const isBotAttachment = (attachment: ChatAttachment): attachment is B.BotAttachment =>
  attachment.type === "image" || attachment.type === "file";
const list = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "bots.list",
  refreshIntervalMs: 30000,
  staleTimeMs: 10000,
  execute: (id: EnvironmentId) =>
    runEnvironmentRpcCommand(id, WS_METHODS.botsList, { includeArchived: true }),
});
const threads = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "bots.threads.list",
  execute: ({ environmentId, botId }: { environmentId: EnvironmentId; botId: string }) =>
    runEnvironmentRpcCommand(environmentId, WS_METHODS.botsThreadsList, { botId }),
});
export function useBotThreads(botId: string, open: boolean) {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    open && environmentId ? threads({ environmentId, input: { environmentId, botId } }) : null,
  );
}
const cards = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "bots.cards.list",
  refreshIntervalMs: 10000,
  execute: (id: EnvironmentId, _emit, previous: Option.Option<typeof B.CardsResult.Type>) => {
    const prior = Option.getOrNull(previous);
    return runEnvironmentRpcCommand(id, WS_METHODS.botsCardsList, {
      status: "all",
      ...(prior ? { sinceVersion: prior.version } : {}),
    }).pipe(Effect.map((result) => (result.unchanged && prior ? prior : result)));
  },
});
const target = (environmentId: EnvironmentId) => ({ environmentId, input: environmentId });
export function useActiveBots() {
  const id = usePrimaryEnvironmentId();
  const data = useEnvironmentQueryData(id ? list(target(id)) : null);
  return data?.bots.filter((bot) => !bot.archived) ?? [];
}
export function useBot(botId: string | undefined) {
  const id = usePrimaryEnvironmentId();
  const data = useEnvironmentQueryData(id && botId ? list(target(id)) : null);
  return data?.bots.find((bot) => bot.id === botId) ?? null;
}
export function useActiveBotCards(enabled: boolean) {
  const id = usePrimaryEnvironmentId();
  const query = enabled && id ? cards(target(id)) : null;
  const data = useEnvironmentQueryData(query);
  const inbox = useEnvironmentQueryRefresh(query);
  const bots = useEnvironmentQueryRefresh(id ? list(target(id)) : null);
  const sessionId = useEnvironmentSessionId(id);
  const canEdit = useAtomValue(status.permissionAtom(id));
  const move = useAtomCommand(status);
  const m = useMessages();
  const refresh = () => {
    inbox.refresh();
    bots.refresh();
  };
  const setStatus = async (input: typeof B.StatusInput.Type) => {
    if (!id) return;
    const result = await move({ environmentId: id, input });
    refresh();
    if (result._tag === "Failure")
      toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
  };
  return {
    cards: data?.cards ?? [],
    refresh,
    setStatus: canEdit && sessionId ? setStatus : undefined,
  };
}
const answer = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsCardsAnswer,
  label: "bots.cards.answer",
});
const batch = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsCardsAnswerBatch,
  label: "bots.cards.answerBatch",
});
const status = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsCardsSetStatus,
  label: "bots.cards.setStatus",
});
const action = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsCardsRunAction,
  label: "bots.cards.runAction",
});
const intake = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsIntakeSend,
  label: "bots.intake.send",
});
const upsert = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsUpsert,
  label: "bots.upsert",
});
const archive = createEnvironmentRpcCommand(connectionAtomRuntime, {
  tag: WS_METHODS.botsArchive,
  label: "bots.archive",
});

export function useBots() {
  const environmentId = usePrimaryEnvironmentId();
  const sessionId = useEnvironmentSessionId(environmentId);
  const pageBehindVersion = usePageBehindServer();
  const bots = useEnvironmentQuery(environmentId ? list(target(environmentId)) : null);
  const inbox = useEnvironmentQuery(
    environmentId && bots.data ? cards(target(environmentId)) : null,
  );
  const canEdit = useAtomValue(answer.permissionAtom(environmentId));
  const m = useMessages();
  const send = useAtomCommand(answer),
    sendBatch = useAtomCommand(batch),
    move = useAtomCommand(status),
    run = useAtomCommand(action),
    ask = useAtomCommand(intake),
    save = useAtomCommand(upsert),
    setArchived = useAtomCommand(archive);
  function bind<I, A>(
    command: (args: {
      environmentId: EnvironmentId;
      input: I;
    }) => Promise<AtomCommandResult<A, unknown>>,
  ) {
    return async (input: I) => {
      if (!environmentId) return null;
      const result = await command({ environmentId, input });
      bots.refresh();
      inbox.refresh();
      if (result._tag === "Success") return result.value;
      toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
      return null;
    };
  }
  async function withAttachments<A>(
    staged: readonly BotComposerAttachment[] | undefined,
    command: (uploads: { attachments?: readonly B.BotAttachment[] }) => Promise<A | null>,
  ) {
    if (!environmentId) return null;
    if (!staged?.length) return command({});
    for (const attachment of staged) {
      const start =
        readAttachmentUpload(attachment.id)?.status === "failed"
          ? retryAttachmentUpload
          : startAttachmentUpload;
      start({ environmentId, image: attachment });
    }
    await refreshExpiredAttachmentUploads({ environmentId, images: staged });
    const attachments = getUploadedAttachments({ environmentId, images: staged });
    if (!attachments?.every(isBotAttachment)) {
      const failed = staged
        .map(({ id }) => readAttachmentUpload(id))
        .find((upload) => upload?.status === "failed");
      toastManager.add({
        type: "error",
        title:
          failed?.status === "failed"
            ? attachmentUploadFailureText(failed, m)
            : m(msg("This connection cannot upload attachments.")),
      });
      return null;
    }
    return command({ attachments });
  }
  const schemaError = bots.isSchemaError || inbox.isSchemaError;
  const error = bots.isSchemaError
    ? bots.error
    : inbox.isSchemaError
      ? inbox.error
      : (bots.error ?? inbox.error);
  return {
    bots: bots.data?.bots ?? [],
    cards: inbox.data?.cards ?? [],
    loading: !bots.data || !inbox.data,
    error,
    schemaError,
    pageBehindVersion,
    unavailable: [bots.failure, inbox.failure].some((e) =>
      Predicate.isTagged(e, "BotsUnavailableError"),
    ),
    draftScope: environmentId && sessionId ? JSON.stringify([environmentId, sessionId]) : null,
    canEdit: canEdit && !!sessionId,
    commands: {
      answer: ({ attachments, ...input }: AttachmentDraft<typeof B.AnswerInput.Type>) =>
        withAttachments(attachments, (uploads) => bind(send)({ ...input, ...uploads })),
      batch: bind(sendBatch),
      status: bind(move),
      action: bind(run),
      intake: ({ attachments, ...input }: AttachmentDraft<typeof B.IntakeInput.Type>) =>
        withAttachments(attachments, (uploads) => bind(ask)({ ...input, ...uploads })),
      upsert: bind(save),
      archive: bind(setArchived),
    },
  };
}
export type BotCommands = ReturnType<typeof useBots>["commands"];

export function useBotRename() {
  const environmentId = usePrimaryEnvironmentId();
  const bots = useEnvironmentQuery(environmentId ? list(target(environmentId)) : null);
  const save = useAtomCommand(upsert);
  const canEdit = useAtomValue(upsert.permissionAtom(environmentId));
  const m = useMessages();
  if (!environmentId || !canEdit) return undefined;
  return async (bot: B.BotRecord, name: string) => {
    const result = await save({ environmentId, input: { ...bot, name } });
    if (result._tag === "Success") bots.refresh();
    else toastManager.add({ type: "error", title: formatEnvironmentQueryError(result.cause, m) });
  };
}
