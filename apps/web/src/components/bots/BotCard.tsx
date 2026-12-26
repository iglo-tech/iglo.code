import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type {
  BotCardRecord,
  BotCardActionKind,
  BotCardAnswer,
  BotTarget,
} from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, MessageSquareTextIcon, PlusIcon } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { BotCommands } from "../../state/bots";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Checkbox } from "../ui/checkbox";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { answerFor, type Draft, type Change } from "./botCards.logic";

export function ThreadLink({ target }: { target: BotTarget }) {
  const gt = useGT();
  return (
    <Link
      className="text-xs text-muted-foreground hover:underline"
      to="/$environmentId/$threadId"
      params={{ environmentId: target.environmentId, threadId: target.threadId }}
    >{gt`Open thread`}</Link>
  );
}

export function BotCard({
  card,
  botName,
  draft,
  staged,
  disabled,
  commands,
  change,
  stage,
  send,
  unstage,
}: {
  card: BotCardRecord;
  botName: string | undefined;
  draft: Draft;
  staged: boolean;
  disabled: boolean;
  commands: BotCommands;
  change: (change: Change) => void;
  stage: () => void;
  send: (answer: BotCardAnswer) => void;
  unstage: () => void;
}) {
  const gt = useGT(),
    m = useMessages();
  const [editing, setEditing] = useState<string | null>(null);
  const [reply, setReply] = useState(false);
  const [busy, setBusy] = useState<BotCardActionKind | "status" | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const kinds = {
    blocker: gt`Blocker`,
    decision: gt`Decision`,
    question: gt`Question`,
    done: gt`Done`,
  };
  const actions = {
    explain: gt`Explain`,
    describe: gt`Describe`,
    recommend: gt`Recommend`,
    visualize: gt`Visualize`,
  };
  const answer = answerFor(draft);
  const done = card.kind === "done";
  const open = card.status === "open";
  const locked = disabled || busy !== null;
  const move = async (status: "open" | "later" | "dismissed") => {
    setBusy("status");
    if (await commands.status({ cardId: card.id, status })) unstage();
    setBusy(null);
  };
  const run = async (action: BotCardActionKind) => {
    setBusy(action);
    const result = await commands.action({ cardId: card.id, action });
    if (result) setExpanded(result.enrichment.id);
    setBusy(null);
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setEditing(null);
      event.currentTarget.blur();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      if (answer && !locked) send(answer);
    }
  };
  const items = open && card.items.length > 0 && (
    <div className="divide-y rounded-lg border">
      {card.items.map((item) => {
        const selected = draft.selectedOptionIds.includes(item.id);
        const comment = Object.hasOwn(draft.itemComments, item.id)
          ? (draft.itemComments[item.id] ?? "")
          : "";
        const active = editing === item.id;
        return (
          <div key={item.id} className="space-y-2 px-3 py-2 has-checked:bg-accent/40">
            <div className="flex items-start gap-1">
              <label className="flex min-w-0 flex-1 items-start gap-2 py-0.5">
                {item.kind === "option" && card.selectionMode !== "none" ? (
                  card.selectionMode === "single" ? (
                    <Radio value={item.id} disabled={locked} />
                  ) : (
                    <Checkbox
                      checked={selected}
                      disabled={locked}
                      onCheckedChange={() => change({ option: item.id, mode: "multi" })}
                    />
                  )
                ) : (
                  <span className="inline-flex w-4.5 shrink-0 justify-center sm:w-4">•</span>
                )}
                <span className="min-w-0 wrap-anywhere">
                  <span className="font-medium">{item.label}</span>{" "}
                  {item.recommended && <Badge variant="success" size="sm">{gt`Recommended`}</Badge>}
                  {item.description && (
                    <span className="mt-0.5 block text-xs text-muted-foreground">
                      {item.description}
                    </span>
                  )}
                </span>
              </label>
              <Button
                size="xs"
                variant="ghost"
                disabled={locked}
                aria-expanded={active}
                onClick={() => setEditing(active ? null : item.id)}
              >
                {comment.trim() ? <MessageSquareTextIcon /> : <PlusIcon />}
                {gt`Comment`}
              </Button>
            </div>
            {active && (
              <Textarea
                size="sm"
                rows={1}
                resizable={false}
                autoFocus
                aria-label={gt`Comment on ${{ item: item.label }}`}
                value={comment}
                disabled={locked}
                onChange={(e) => change({ item: item.id, text: e.target.value })}
                onKeyDown={keyDown}
              />
            )}
          </div>
        );
      })}
    </div>
  );
  const date = new Date(card.updatedAt).toISOString();
  return (
    <article
      id={"bot-card-" + card.id}
      tabIndex={-1}
      className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm text-card-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <header className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={done ? "success" : card.kind === "blocker" ? "warning" : "info"}>
          {kinds[card.kind]}
        </Badge>
        {botName && (
          <Link
            to="/bots/$botId"
            params={{ botId: card.botId }}
            className="truncate hover:underline"
          >
            {botName}
          </Link>
        )}
        <time dateTime={date}>{formatRelativeTimeLabel(date, m)}</time>
        <span className="ms-auto">
          <ThreadLink target={card} />
        </span>
        <Menu>
          <MenuTrigger
            disabled={locked}
            render={<Button variant="ghost" size="icon-xs" aria-label={gt`More actions`} />}
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {open ? (
              <MenuItem onClick={() => void move("later")}>{gt`Later`}</MenuItem>
            ) : (
              <MenuItem onClick={() => void move("open")}>{gt`Move back to Open`}</MenuItem>
            )}
            {card.status !== "dismissed" && (
              <MenuItem onClick={() => void move("dismissed")}>{gt`Dismiss`}</MenuItem>
            )}
          </MenuPopup>
        </Menu>
      </header>
      <h2 className="font-semibold wrap-anywhere" dir="auto">
        {card.title}
      </h2>
      {card.body && <ChatMarkdown text={card.body} cwd={undefined} />}
      {!open ? (
        <Button
          size="xs"
          variant="outline"
          disabled={locked}
          onClick={() => void move("open")}
        >{gt`Move back to Open`}</Button>
      ) : (
        <>
          {card.selectionMode === "single" && items ? (
            <RadioGroup
              aria-label={card.title}
              value={draft.selectedOptionIds[0] ?? null}
              onValueChange={(value) => {
                if (typeof value === "string") change({ option: value, mode: "single" });
              }}
            >
              {items}
            </RadioGroup>
          ) : (
            items
          )}
          <div className="flex flex-wrap gap-1 text-muted-foreground">
            {(["explain", "describe", "recommend", "visualize"] as const).map((action) => (
              <Button
                key={action}
                size="xs"
                variant="ghost"
                disabled={locked}
                onClick={() => void run(action)}
              >
                {busy === action && <Spinner />}
                {actions[action]}
              </Button>
            ))}
          </div>
          {card.enrichments.map((extra) => (
            <details
              key={extra.id}
              open={expanded === extra.id}
              className="space-y-2 rounded-lg border p-3"
            >
              <summary
                className="cursor-pointer text-xs font-medium"
                onClick={(e) => {
                  e.preventDefault();
                  setExpanded(expanded === extra.id ? null : extra.id);
                }}
              >
                {actions[extra.action]}
              </summary>
              {expanded === extra.id &&
                (extra.format === "html" ? (
                  <HtmlRenderFrame html={extra.content} title={card.title} />
                ) : (
                  <ChatMarkdown text={extra.content} cwd={undefined} />
                ))}
            </details>
          ))}
          <footer className="space-y-2 border-t pt-3">
            {done && (
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={reply}
                  onClick={() => setReply(!reply)}
                >{gt`Reply`}</Button>
                <Button
                  size="sm"
                  disabled={locked || !!answer}
                  onClick={() => send({ action: "ack" })}
                >{gt`Ack`}</Button>
              </div>
            )}
            {(!done || reply) && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <div className="min-w-36 flex-1">
                  <Textarea
                    size="sm"
                    rows={1}
                    resizable={false}
                    disabled={locked}
                    placeholder={gt`Add a note…`}
                    value={draft.freeText}
                    onChange={(e) => change({ freeText: e.target.value })}
                    onKeyDown={keyDown}
                  />
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked || !answer || staged}
                  onClick={stage}
                >
                  {staged ? gt`Staged` : gt`Stage`}
                </Button>
                <Button
                  size="sm"
                  disabled={locked || !answer}
                  onClick={() => answer && send(answer)}
                >{gt`Send`}</Button>
              </div>
            )}
          </footer>
        </>
      )}
    </article>
  );
}
