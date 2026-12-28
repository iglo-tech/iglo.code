import { plainCardText } from "./botCardText";
import type { BotCardRecord, BotRecord } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { ArrowUpIcon, CornerUpLeftIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { BotCommands } from "../../state/bots";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { EMPTY_COMPOSER_CONTEXT_RECORDS } from "../composerContextPresentation";
import { ComposerSurface, composerMainSurfaceClassName } from "../chat/ComposerSurface";
import { Button } from "../ui/button";
import { Popover, PopoverTrigger, PopoverPopup } from "../ui/popover";
import { Switch } from "../ui/switch";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { BotMachinePicker, BotModelPicker } from "./BotPickers";
import type { useBotDraft } from "./useBotDraft";
import { availableChoices, hasCardAnswer, type Draft, type Change } from "./botCards.logic";

export function BotComposer({
  bot,
  editorRef,
  card,
  open,
  draft,
  draftKey,
  task,
  change,
  commands,
  sending,
  answered,
  unsaved,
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
  draftKey: string;
  task: ReturnType<typeof useBotDraft>;
  change: (input: Change) => void;
  commands: BotCommands;
  sending: boolean;
  answered: boolean;
  unsaved: boolean;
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
  const disabled = sending;
  const choices = card ? availableChoices(draft, card) : [];
  const stale = choices.length !== draft.selectedOptionIds.length;
  const ready = card ? !answered && !stale && hasCardAnswer(draft, card.kind) : !!text.trim();
  const submit = async () => {
    if (!ready || disabled) return;
    if (card) {
      send();
      return;
    }
    const result = await task.submit((current) =>
      commands.intake({
        botId: bot.id,
        text: current.freeText.trim(),
        forceNewThread: current.forceNewThread,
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
      <ComposerSurface.Shell>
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
                  onPaste={() => {}}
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
                  disabled={disabled}
                  className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-xs"
                >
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
                  {disabled ? <Spinner /> : <ArrowUpIcon className="size-5" />}
                </button>
              </div>
            </div>
          </div>
        </ComposerSurface.Host>
      </ComposerSurface.Shell>
    </div>
  );
}
