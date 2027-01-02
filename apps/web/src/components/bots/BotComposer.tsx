import { useAtomValue } from "@effect/atom-react";
import { composerRequiresModifier } from "@t3tools/client-runtime/composer-shortcut-context";
import { isPasteAsTextShortcut } from "@t3tools/client-runtime/text-paste";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { BotCardRecord, BotRecord } from "@t3tools/contracts/bots";
import {
  type ChatFileAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Option from "effect/Option";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowUpIcon, CornerUpLeftIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import { collapseExpandedComposerCursor, replaceTextRange } from "../../composer-logic";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useClientSettings } from "../../hooks/useSettings";
import {
  useHasSoftwareKeyboard,
  useSoftwareKeyboardOpen,
} from "../../hooks/useSoftwareKeyboardOpen";
import { useTheme } from "../../hooks/useTheme";
import { releaseAttachmentUpload } from "../../lib/attachmentUploadQueue";
import { isEditableFocused } from "../../lib/editableFocus";
import { isMacPlatform } from "../../lib/utils";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import type { BotCommands } from "../../state/bots";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
} from "../chat/ComposerAttachmentStrip";
import {
  ComposerDictationLevelPill,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "../chat/ComposerSpeechButton";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { VoiceInputSetup } from "../chat/VoiceInputSetup";
import {
  composerOtherFilesForPresentation,
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  isPreviewableComposerVideo,
} from "../chat/composerAttachmentFiles";
import { decideComposerClipboardPaste } from "../chat/composerAttachmentStaging";
import { composerEditorCommandKeyHandler } from "../chat/composerCommandKey";
import { countPreparingComposerImages } from "../chat/preparingComposerImages";
import { useComposerAttachmentIntake } from "../chat/useComposerAttachmentIntake";
import { useComposerDraftUploadSync } from "../chat/useComposerDraftUploadSync";
import { makeWorkspaceFileDropHandlers } from "../chat/workspaceFileDrop";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { BotMachinePicker, BotModelPicker } from "./BotPickers";
import { plainCardText } from "./botCardText";
import { availableChoices, hasCardAnswer, type Change, type Draft } from "./botCards.logic";
import type { useBotDraft } from "./useBotDraft";

const FALLBACK_ENVIRONMENT_ID = EnvironmentId.make("local");
const EMPTY_STRING_ARRAY: ReadonlyArray<string> = [];
const EMPTY_INLINE_FILE_IDS = new Set<string>();
const EMPTY_SNAPSHOT_ANIMATIONS = [] as const;
const EMPTY_PENDING_USER_INPUTS = [] as const;
const NOOP_COPY_SNAPSHOT = async () => {};
const NOOP_INSERT_REFERENCES = () => false;

export function BotComposer({
  bot,
  editorRef,
  card,
  open,
  draft,
  recipient,
  change,
  commands,
  sending,
  answered,
  send,
  select,
  detach,
  allowIntake,
  onExpandImage,
  onFileOpen,
}: {
  bot: BotRecord;
  editorRef: RefObject<ComposerPromptEditorHandle | null>;
  card: BotCardRecord | undefined;
  open: readonly BotCardRecord[];
  draft: Draft;
  recipient: ReturnType<typeof useBotDraft>;
  change: (input: Change) => void;
  commands: BotCommands;
  sending: boolean;
  answered: boolean;
  send: () => void;
  select: (card: BotCardRecord) => void;
  detach: () => void;
  allowIntake: boolean;
  onExpandImage: (preview: ExpandedImagePreview) => void;
  onFileOpen?: ((attachment: ChatFileAttachment) => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const { resolvedTheme } = useTheme();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const { sendShortcut, composerRichTextEnabled, snapShotAnimations } = useClientSettings(
    (settings) => ({
      sendShortcut: settings.sendShortcut,
      composerRichTextEnabled: settings.composerRichTextEnabled,
      snapShotAnimations: settings.snapShotAnimations,
    }),
  );
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const primaryEnvironment = environments.find(
    (entry) => entry.environmentId === primaryEnvironmentId,
  );
  const serverConfig = primaryEnvironment?.serverConfig ?? null;
  const attachmentUploadsCapabilityKnown = serverConfig !== null;
  const supportsAttachmentUploads = serverConfig !== null;
  const preparedConnection = Option.getOrNull(usePreparedConnection(primaryEnvironmentId));
  const { maxFileAttachmentBytes: primaryMaxFileBytes, indirectRoute } = environmentFileUploadLimit(
    serverConfig,
    preparedConnection,
  );
  const targetEnvironmentId =
    card?.environmentId ?? bot.defaultEnvironmentId ?? primaryEnvironmentId;
  const isLinkedTarget =
    primaryEnvironmentId !== null &&
    targetEnvironmentId !== null &&
    targetEnvironmentId !== primaryEnvironmentId;
  const maxFileAttachmentBytes =
    primaryMaxFileBytes !== null && isLinkedTarget
      ? Math.min(primaryMaxFileBytes, PROVIDER_SEND_TURN_MAX_FILE_BYTES)
      : primaryMaxFileBytes;
  const fileStagingLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    maxFileAttachmentBytes,
  });
  const canOperatePrimary = useEnvironmentScope(
    primaryEnvironmentId,
    AuthOrchestrationOperateScope,
  );
  const effectiveEnvironmentId = primaryEnvironmentId ?? FALLBACK_ENVIRONMENT_ID;

  const editorHost = useRef<HTMLDivElement>(null);
  const pasteAsTextShortcutUntilRef = useRef(0);
  const replyId = card?.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refresh can replace a reply recipient while the user is still typing.
  useEffect(() => {
    const host = editorHost.current;
    if (!replyId || !host) return;
    return () => {
      const active = host.ownerDocument.activeElement;
      if (active instanceof HTMLElement && host.contains(active)) active.blur();
    };
  }, [replyId]);

  const [cursor, setCursor] = useState(0);
  const [topics, setTopics] = useState(false);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const text = draft.freeText;
  const promptRef = useRef(text);
  const {
    images,
    files,
    attachments,
    preparingImages,
    unsaved,
    key: draftKey,
    draftTarget: attachmentDraftTarget,
  } = recipient;
  const composerImagesRef = useRef(images);
  const composerFilesRef = useRef(files);
  const isRevertingCheckpointRef = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps refs in step with the controlled bot draft for shared attachment intake, key, and dictation callbacks
  useEffect(() => {
    promptRef.current = text;
    composerImagesRef.current = images;
    composerFilesRef.current = files;
  }, [text, images, files]);
  const setText = (freeText: string) => {
    promptRef.current = freeText;
    change({ freeText });
  };

  const disabled = sending;
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const addDraftImages = useComposerDraftStore((store) => store.addImages);
  const addDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeDraftImage = useComposerDraftStore((store) => store.removeImage);

  const { addComposerAttachments, removeComposerImage, foldPastedText } =
    useComposerAttachmentIntake({
      isPasteAsTextShortcutTaken: () => false,
      activeThreadId: disabled || answered ? null : ThreadId.make(draftKey),
      activePendingProgress: null,
      activePendingIsResponding: false,
      pendingUserInputs: EMPTY_PENDING_USER_INPUTS,
      supportsQuestionAttachments: false,
      isLiteralPendingAnswer: false,
      projectSelectionRequired: false,
      questionAttachmentTarget: null,
      attachmentTargetKey: draftKey,
      attachmentDraftTarget,
      fileStagingLimit,
      indirectUploadRoute: indirectRoute,
      promptRef,
      composerImagesRef,
      composerFilesRef,
      composerEditorRef: editorRef,
      isRevertingCheckpointRef,
      setThreadError: (_threadId, error) => {
        if (error) toastManager.add({ type: "error", title: error });
      },
      countReservedAttachments: () => {
        const currentDraft = useComposerDraftStore
          .getState()
          .getComposerDraft(attachmentDraftTarget);
        return (
          (currentDraft?.images.length ?? 0) +
          (currentDraft?.files.length ?? 0) +
          countPreparingComposerImages(draftKey)
        );
      },
      addComposerImage: (image, addition) =>
        addDraftImages(attachmentDraftTarget, [image], addition ? { addition } : undefined),
      addComposerImagesToDraft: (nextImages, addition) =>
        addDraftImages(attachmentDraftTarget, nextImages, addition ? { addition } : undefined),
      addComposerFilesToDraft: (nextFiles, options) =>
        addDraftFiles(attachmentDraftTarget, nextFiles, options),
      removeComposerImageFromDraft: (imageId) => {
        releaseAttachmentUpload(imageId);
        removeDraftImage(attachmentDraftTarget, imageId);
      },
      insertAttachmentReferences: NOOP_INSERT_REFERENCES,
    });

  useComposerDraftUploadSync({
    environmentId: primaryEnvironmentId,
    attachmentUploadsCapabilityKnown,
    supportsAttachmentUploads,
    canOperateThread: canOperatePrimary,
    maxFileAttachmentBytes,
    images,
    files,
    draftTarget: attachmentDraftTarget,
  });

  const addFiles = (incoming: File[]) => {
    if (!disabled && !answered) {
      void addComposerAttachments(incoming, { skipImageInlineChip: true });
    }
  };
  const drop = makeWorkspaceFileDropHandlers({
    setDragActive: setDragging,
    addFiles,
    addFolders: addFiles,
  });

  const speechInput = useEnvironmentSpeechInput({
    environmentId: effectiveEnvironmentId,
    ownerKey: draftKey,
    disabled: !primaryEnvironmentId || disabled || answered,
    label: card ? plainCardText(card.title) : bot.name,
    presented: true,
    allowDraftEdits: true,
    readsActivity: false,
    inlineSetup: true,
    readDraft: () => ({
      text: promptRef.current,
      selection: editorRef.current?.readSelectionRange() ?? {
        start: promptRef.current.length,
        end: promptRef.current.length,
      },
    }),
    commitDraft: (nextText, selection) => {
      setText(nextText);
      setCursor(collapseExpandedComposerCursor(nextText, selection.end));
    },
  });
  const speechDownload = speechInput.state.phase === "idle" ? (speechInput.download ?? null) : null;
  const showMic = speechInput.available || speechDownload || speechInput.busyElsewhere;

  const attachmentLimitError = getProviderAttachmentLimitError(attachments) ?? null;
  const fileCapabilityBlockReason =
    attachmentLimitError ??
    (primaryEnvironmentId
      ? fileAttachmentCapabilityBlockReason(
          {
            files,
            environmentId: primaryEnvironmentId,
            attachmentUploadsCapabilityKnown,
            supportsAttachmentUploads,
            maxFileAttachmentBytes,
            indirectRoute,
          },
          m,
        )
      : null);
  const choices = card ? availableChoices(draft, card) : [];
  const stale = choices.length !== draft.selectedOptionIds.length;
  const ready =
    !recipient.preparing &&
    !speechInput.blocksSubmission &&
    fileCapabilityBlockReason === null &&
    (card
      ? !answered &&
        !stale &&
        hasCardAnswer(draft, card.kind, attachments.length > 0, card.selectionMode)
      : !!text.trim() || attachments.length > 0);

  const submit = async () => {
    if (!ready || disabled) return;
    if (card) {
      send();
      return;
    }
    const result = await recipient.submit((current) =>
      commands.intake({
        botId: bot.id,
        text: current.freeText.trim(),
        forceNewThread: current.forceNewThread,
        ...(attachments.length ? { attachments } : {}),
      }),
    );
    if (!result) return;
    toastManager.add({
      type: "success",
      title:
        result.routedTo === "new"
          ? gt`Started “${{ title: result.title }}”`
          : gt`Sent to ${{ name: bot.name }}`,
    });
  };

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: { expandedCursorAfterReplace?: number },
  ): boolean => {
    const current = promptRef.current;
    const { text: nextText, cursor: nextExpandedCursor } = replaceTextRange(
      current,
      rangeStart,
      rangeEnd,
      replacement,
    );
    setText(nextText);
    setCursor(
      collapseExpandedComposerCursor(
        nextText,
        options?.expandedCursorAfterReplace ?? nextExpandedCursor,
      ),
    );
    return true;
  };

  const onCommandKeyDown = (key: string, event: KeyboardEvent, isTaskItem?: boolean) =>
    composerEditorCommandKeyHandler({
      keybindings,
      getShortcutContext: (eventTarget) => ({
        terminalFocus: false,
        terminalOpen: false,
        previewFocus: false,
        previewOpen: false,
        rightPanelOpen: false,
        editableFocus: isEditableFocused(eventTarget),
        modelPickerOpen: false,
        composerFocus: true,
        draftThreadRoute: !card,
        turnRunning: false,
        composerEmpty: promptRef.current.trim().length === 0 && attachments.length === 0,
        composerRequiresModifier: composerRequiresModifier(sendShortcut, promptRef.current),
        isWeb: true,
        isDesktop: false,
      }),
      sendShortcut,
      composerRichTextEnabled,
      isDraftThread: !card,
      isRunning: false,
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isLiteralPendingAnswer: false,
      promptRef,
      composerEditorRef: editorRef,
      readComposerSnapshot: () => ({ value: promptRef.current }),
      applyPromptReplacement,
      onBeforeSubmit: (pressedKey, pressedEvent, submissionIntent) => {
        if (!topics) return false;
        if (pressedKey === "Escape" && !pressedEvent.isComposing && pressedEvent.keyCode !== 229) {
          setTopics(false);
          return true;
        }
        if (
          pressedKey === "Enter" &&
          !pressedEvent.shiftKey &&
          !pressedEvent.isComposing &&
          pressedEvent.keyCode !== 229
        ) {
          if (submissionIntent !== null) return true;
          setTopics(false);
          return false;
        }
        return false;
      },
      onSubmit: () => {
        void submit();
      },
    })(key, event, isTaskItem);

  const switchTopic = (next?: BotCardRecord) => {
    if (topics && text.endsWith("@")) setText(text.slice(0, -1));
    setTopics(false);
    if (next) select(next);
    else detach();
    requestAnimationFrame(() => editorRef.current?.focusAtEnd());
  };

  const videos = files.filter((file) => isPreviewableComposerVideo(file, effectiveEnvironmentId));
  const otherFiles = composerOtherFilesForPresentation(
    files,
    effectiveEnvironmentId,
    EMPTY_INLINE_FILE_IDS,
  );
  const previewFile =
    previewFileId === null ? null : (files.find((file) => file.id === previewFileId) ?? null);
  const visiblePreparingImages = preparingImages.filter((image) => !image.hidden);
  const dictationLevelFloats =
    speechInput.state.phase === "recording" || speechInput.state.phase === "transcribing";

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pt-2 pb-3 sm:px-5">
      {unsaved && (
        <p
          role="status"
          className="mb-1 px-2 text-xs text-warning"
        >{gt`This draft is only in this tab. Closing or reloading it will lose your changes.`}</p>
      )}
      <ComposerSurface.Shell
        onDragEnter={drop.onDragEnter}
        onDragOver={drop.onDragOver}
        onDragLeave={drop.onDragLeave}
        onDropCapture={drop.onDrop}
        onKeyDownCapture={(event) => {
          if (isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))) {
            pasteAsTextShortcutUntilRef.current = Date.now() + 1_000;
          }
        }}
        className={dragging ? "rounded-2xl ring-2 ring-primary" : undefined}
      >
        <ComposerSurface.Host>
          <div className="relative">
            {dictationLevelFloats ? (
              <div
                data-chat-composer-dictation-pill="true"
                className="pointer-events-none absolute inset-x-0 bottom-full z-20 mb-2 flex justify-center"
              >
                <ComposerDictationLevelPill
                  ownerKey={draftKey}
                  live={speechInput.state.phase === "recording"}
                />
              </div>
            ) : null}
            <div data-chat-composer-main-surface="true" className={composerMainSurfaceClassName()}>
              <div data-chat-composer-surface="true">
                {card && (
                  <div className="space-y-1 rounded-t-2xl border-b bg-muted/40 px-3 py-2">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <CornerUpLeftIcon className="size-3.5 shrink-0" />
                      <span className="flex-1 truncate">{gt`Replying to: ${{ title: plainCardText(card.title) }}`}</span>
                      {allowIntake && (
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={disabled}
                          onClick={() => switchTopic()}
                        >
                          <XIcon />
                          {gt`New task`}
                        </Button>
                      )}
                    </div>
                    {stale && (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={disabled}
                        onClick={() => change({ keepOptions: choices })}
                      >{gt`Remove unavailable choices`}</Button>
                    )}
                    {choices.length > 0 && (
                      <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
                        {choices.map((id) => (
                          <button
                            type="button"
                            className="flex max-w-full items-center gap-1 rounded-md border bg-background px-2 py-1 text-xs hover:bg-accent"
                            disabled={disabled}
                            key={id}
                            onClick={() => change({ option: id, mode: "multi" })}
                          >
                            ✓{" "}
                            <span className="truncate">
                              {plainCardText(card.items.find((i) => i.id === id)?.label ?? "")}
                            </span>
                            <XIcon className="size-3 shrink-0" />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                <div ref={editorHost} className="px-4 py-3">
                  <div className="contents" inert={speechInput.freezesEditor || undefined}>
                    {(images.length > 0 ||
                      visiblePreparingImages.length > 0 ||
                      videos.length > 0) && (
                      <ComposerAttachmentMediaRow
                        images={images}
                        expandedImages={images}
                        preparingImages={visiblePreparingImages}
                        videos={videos}
                        pendingSnapShotAnimations={EMPTY_SNAPSHOT_ANIMATIONS}
                        pendingSnapShotIds={EMPTY_STRING_ARRAY}
                        uncommittedSnapShotIds={EMPTY_STRING_ARRAY}
                        nonPersistedImageIds={EMPTY_STRING_ARRAY}
                        snapShotAnimations={snapShotAnimations}
                        supportsAttachmentUploads={supportsAttachmentUploads}
                        maxFileAttachmentBytes={maxFileAttachmentBytes}
                        environmentId={effectiveEnvironmentId}
                        attachmentDraftTarget={attachmentDraftTarget}
                        canOperateThread={canOperatePrimary && !disabled && !answered}
                        onCopySnapshot={NOOP_COPY_SNAPSHOT}
                        onSaveImageEdit={(imageId, edited) =>
                          recipient.replaceImageFile(imageId, edited)
                        }
                        onExpandImage={onExpandImage}
                        onFileOpen={(attachment) => {
                          if (onFileOpen) onFileOpen(attachment);
                          else setPreviewFileId(attachment.id);
                        }}
                        onRemoveImage={removeComposerImage}
                        onRemoveFile={recipient.removeFile}
                      />
                    )}
                    {otherFiles.length > 0 && (
                      <ComposerAttachmentFileList
                        files={otherFiles}
                        resolvedTheme={resolvedTheme}
                        supportsAttachmentUploads={supportsAttachmentUploads}
                        maxFileAttachmentBytes={maxFileAttachmentBytes}
                        fileStagingLimit={fileStagingLimit}
                        environmentId={effectiveEnvironmentId}
                        attachmentDraftTarget={attachmentDraftTarget}
                        canOperateThread={canOperatePrimary && !disabled && !answered}
                        onPreviewFile={setPreviewFileId}
                        onRemoveFile={recipient.removeFile}
                      />
                    )}
                  </div>
                  {previewFile && !speechInput.freezesEditor ? (
                    <ComposerFilePreviewDialog
                      file={previewFile}
                      onRemove={recipient.removeFile}
                      onPreviewFileIdChange={setPreviewFileId}
                    />
                  ) : null}
                  <ComposerPromptEditor
                    editorRef={editorRef}
                    draftKey={draftKey}
                    richTextEnabled={composerRichTextEnabled}
                    value={text}
                    cursor={cursor}
                    contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                    skills={[]}
                    disabled={disabled || answered || speechInput.freezesEditor}
                    placeholder={
                      card
                        ? gt`Reply`
                        : !open.length
                          ? gt`Message ${{ name: bot.name }}…`
                          : gt`Message ${{ name: bot.name }}… (type @ to reply to a card)`
                    }
                    className="max-h-40 min-h-10"
                    onPaste={(event, readClipboard) => {
                      if (speechInput.freezesEditor) {
                        event.preventDefault();
                        return;
                      }
                      const bypassAutoAttachment =
                        Date.now() <= pasteAsTextShortcutUntilRef.current;
                      pasteAsTextShortcutUntilRef.current = 0;
                      const decision = decideComposerClipboardPaste({
                        clipboardData: event.clipboardData,
                        bypassAutoAttachment,
                        canAttachFiles: !disabled && !answered,
                        hasPastedContext: false,
                        pastedContextHasFiles: false,
                      });
                      if (decision.kind === "unready-image") {
                        event.preventDefault();
                        event.stopPropagation();
                        toastManager.add({
                          type: "error",
                          title: m(
                            msg(
                              "The pasted image has not finished copying. Paste again in a moment.",
                            ),
                          ),
                        });
                        return;
                      }
                      if (decision.kind === "attachments") {
                        event.preventDefault();
                        event.stopPropagation();
                        const incoming = [...decision.folders, ...decision.files];
                        if (incoming.length > 0) addFiles(incoming);
                        return;
                      }
                      if (decision.imagesBesideText.length > 0) {
                        addFiles(decision.imagesBesideText);
                      }
                      const paste = readClipboard(bypassAutoAttachment);
                      if (!foldPastedText(paste.text, bypassAutoAttachment)) {
                        return;
                      }
                      event.preventDefault();
                      event.stopPropagation();
                    }}
                    onChange={(value, pos, _expanded, _adjacent, _ids, changed) => {
                      setCursor(pos);
                      if (changed) {
                        setText(value);
                        setTopics(open.length > 0 && value.endsWith("@") && pos === value.length);
                      }
                    }}
                    onCommandKeyDown={onCommandKeyDown}
                  />
                </div>
                {fileCapabilityBlockReason ? (
                  <p role="alert" className="px-4 pb-2 text-xs text-destructive">
                    {fileCapabilityBlockReason}
                  </p>
                ) : null}
                <div data-chat-composer-footer="true" className="flex items-end gap-1 px-2 pb-2">
                  <fieldset
                    disabled={disabled || answered || speechInput.freezesEditor}
                    className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs"
                  >
                    <ComposerAttachInput
                      key={draftKey}
                      ref={fileInput}
                      onPickFiles={(incoming) => addFiles(incoming)}
                    />
                    <ComposerAttachButton onOpenPicker={() => fileInput.current?.click()} />
                    <BotModelPicker
                      role="worker"
                      machine={bot.defaultEnvironmentId}
                      value={bot.models?.worker ?? null}
                      onChange={(worker) =>
                        void commands.upsert({ ...bot, models: { ...bot.models, worker } })
                      }
                    />
                    <BotMachinePicker
                      compact
                      value={bot.defaultEnvironmentId}
                      onChange={(defaultEnvironmentId) =>
                        void commands.upsert({ ...bot, defaultEnvironmentId })
                      }
                    />
                    {open.length > 0 && (
                      <Popover open={topics} onOpenChange={setTopics}>
                        <PopoverTrigger
                          render={<Button size="sm-pill" variant="ghost" />}
                        >{gt`@ Topic`}</PopoverTrigger>
                        <PopoverPopup side="top" initialFocus={false} finalFocus={false}>
                          <div className="grid max-h-64 overflow-y-auto text-sm">
                            {allowIntake && (
                              <button
                                type="button"
                                className="rounded px-2 py-1.5 text-start hover:bg-accent"
                                onClick={() => switchTopic()}
                              >{gt`New task for ${{ name: bot.name }}`}</button>
                            )}
                            {open.map((item) => (
                              <button
                                type="button"
                                key={item.id}
                                className="truncate rounded px-2 py-1.5 text-start hover:bg-accent"
                                onClick={() => switchTopic(item)}
                              >
                                {plainCardText(item.title)}
                              </button>
                            ))}
                          </div>
                        </PopoverPopup>
                      </Popover>
                    )}
                    {!card && (
                      <label className="flex items-center gap-1.5 text-muted-foreground">
                        <Switch
                          size="sm"
                          checked={draft.forceNewThread}
                          onCheckedChange={(forceNewThread) => change({ forceNewThread })}
                        />
                        {gt`New thread`}
                      </label>
                    )}
                  </fieldset>
                  <div className="flex shrink-0 items-center gap-1">
                    {showMic || speechInput.state.phase === "error" ? (
                      <>
                        <ComposerSpeechNotice
                          state={speechInput.state}
                          download={speechDownload}
                          disabled={
                            !primaryEnvironmentId ||
                            disabled ||
                            answered ||
                            (!speechInput.available && speechInput.state.errorAction !== "settings")
                          }
                          onStart={() => void speechInput.start()}
                          onCancel={() => speechInput.cancel()}
                          onCancelDownload={() => void speechInput.setup.cancelDownload()}
                          onSkipPostProcessing={() => speechInput.skipPostProcessing()}
                        />
                        {showMic ? (
                          <ComposerSpeechControls
                            floatingStatus
                            download={speechDownload}
                            state={speechInput.state}
                            shortcutLabel={null}
                            rawAudio={speechInput.rawAudio}
                            disabled={
                              !primaryEnvironmentId ||
                              disabled ||
                              answered ||
                              speechInput.busyElsewhere
                            }
                            onStart={() => void speechInput.start()}
                            onPrewarm={speechInput.prewarm}
                            onStop={() => void speechInput.stop()}
                            onCancel={() => speechInput.cancel()}
                            onSkipPostProcessing={() => speechInput.skipPostProcessing()}
                          />
                        ) : null}
                      </>
                    ) : null}
                    <VoiceInputSetup
                      environmentId={speechInput.transcriptionEnvironmentId}
                      open={speechInput.setup.open}
                      choosing={speechInput.setup.choosing}
                      onChooseDestination={(id) => void speechInput.setup.chooseDestination(id)}
                      step={speechInput.setup.step}
                      status={speechInput.status}
                      model={speechInput.setup.model}
                      language={speechInput.setup.language}
                      downloading={speechInput.setup.downloading}
                      error={speechInput.setup.error}
                      onOpenChange={speechInput.setup.setOpen}
                      onRetryCatalog={speechInput.setup.retryCatalog}
                      onDownload={() => void speechInput.setup.download()}
                      onCancelDownload={() => void speechInput.setup.cancelDownload()}
                      onStartRecording={() => void speechInput.setup.startRecording()}
                    />
                    <button
                      type="button"
                      aria-label={gt`Send`}
                      disabled={disabled || !ready}
                      onClick={() => void submit()}
                      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover disabled:opacity-64"
                    >
                      {disabled || recipient.preparing ? (
                        <Spinner />
                      ) : (
                        <ArrowUpIcon className="size-5" />
                      )}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
