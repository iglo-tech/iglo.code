import type { BotCardRecord, BotRecord } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { ArrowUpIcon, CornerUpLeftIcon, ImageIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { BotCommands } from "../../state/bots";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { ComposerAttachButton, ComposerAttachInput } from "../chat/ComposerAttachmentStrip";
import { ComposerImageThumbnail } from "../chat/ComposerImageThumbnail";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "../chat/workspaceFileDrop";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { BotMachinePicker, BotModelPicker } from "./BotPickers";
import { plainCardText } from "./botCardText";
import { availableChoices, hasCardAnswer, type Draft, type Change } from "./botCards.logic";
import type { useBotDraft } from "./useBotDraft";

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
}) {
  const gt = useGT();
  const editorHost = useRef<HTMLDivElement>(null);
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
  const text = draft.freeText;
  const setText = (freeText: string) => {
    change({ freeText });
  };
  const { images, unsaved, key: draftKey } = recipient;
  const disabled = sending;
  const fileInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const addFiles = (files: File[]) => {
    if (!disabled && !answered) void recipient.addImages(files);
  };
  const drop = makeWorkspaceFileDropHandlers({
    setDragActive: setDragging,
    addFiles,
    addFolders: addFiles,
  });
  const choices = card ? availableChoices(draft, card) : [];
  const stale = choices.length !== draft.selectedOptionIds.length;
  const ready =
    !recipient.preparing &&
    (card
      ? !answered && !stale && hasCardAnswer(draft, card.kind, !!images.length, card.selectionMode)
      : !!text.trim() || !!images.length);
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
        ...(images.length ? { images } : {}),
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
  const switchTopic = (next?: BotCardRecord) => {
    if (topics && text.endsWith("@")) setText(text.slice(0, -1));
    setTopics(false);
    if (next) select(next);
    else detach();
    requestAnimationFrame(() => editorRef.current?.focusAtEnd());
  };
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
        className={dragging ? "rounded-2xl ring-2 ring-primary" : undefined}
      >
        <ComposerSurface.Host>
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
                {images.length > 0 && (
                  <div className="mb-3 flex max-w-full gap-2 overflow-x-auto">
                    {images.map((image) => (
                      <div
                        key={image.id}
                        className="relative size-16 shrink-0 overflow-hidden rounded-lg border border-border/80 bg-background"
                      >
                        <ComposerImageThumbnail
                          file={image.file}
                          alt={image.name}
                          className="size-full object-cover"
                          fallback={<ImageIcon className="size-4" />}
                        />
                        <span className="absolute right-1 top-1 flex">
                          <Button
                            variant="media-close"
                            size="icon-xs"
                            disabled={disabled || answered || recipient.preparing}
                            onClick={() => recipient.removeImage(image)}
                            aria-label={gt`Remove ${{ name: image.name }}`}
                          >
                            <XIcon />
                          </Button>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                <ComposerPromptEditor
                  editorRef={editorRef}
                  draftKey={draftKey}
                  value={text}
                  cursor={cursor}
                  contextRecords={EMPTY_COMPOSER_CONTEXT_RECORDS}
                  skills={[]}
                  disabled={disabled || answered}
                  placeholder={
                    card
                      ? gt`Reply`
                      : !open.length
                        ? gt`Message ${{ name: bot.name }}…`
                        : gt`Message ${{ name: bot.name }}… (type @ to reply to a card)`
                  }
                  className="max-h-40 min-h-10"
                  onPaste={(event) => {
                    const { files } = splitTransferredFiles(event.clipboardData);
                    if (!files.length) return;
                    event.preventDefault();
                    addFiles(files);
                  }}
                  onChange={(value, pos, _expanded, _adjacent, _ids, changed) => {
                    setCursor(pos);
                    if (changed) {
                      setText(value);
                      setTopics(open.length > 0 && value.endsWith("@") && pos === value.length);
                    }
                  }}
                  onCommandKeyDown={(key, event) => {
                    if (key !== "Enter" || event.shiftKey || event.isComposing) return false;
                    if (!topics) void submit();
                    return true;
                  }}
                />
              </div>
              <div data-chat-composer-footer="true" className="flex items-end gap-1 px-2 pb-2">
                <fieldset
                  disabled={disabled || answered}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs"
                >
                  <ComposerAttachInput
                    key={draftKey}
                    ref={fileInput}
                    accept="image/gif,image/heic,image/heif,image/jpeg,image/png,image/webp"
                    onPickFiles={addFiles}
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
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
