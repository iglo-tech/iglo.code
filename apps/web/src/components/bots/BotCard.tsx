import { randomUUID } from "../../lib/utils";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { BotCardRecord, BotCardActionKind, BotCardAnswer } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, MessageSquareTextIcon, PlusIcon } from "lucide-react";
import { BotComment } from "./BotComment";
import { observeSelectionActions, resolveSelectionToolbarPosition } from "~/lib/selectionActions";
import { AssistantSelectionMenu } from "../chat/AssistantSelectionMenu";
import { useId, useRef, useEffect, useState } from "react";
import type { BotCommands } from "../../state/bots";
import { wordsHast } from "~/markdown/wordsHast";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Checkbox } from "../ui/checkbox";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { answerFor, type Draft, type Change } from "./botCards.logic";

function CardInlineMarkdown({ text }: { text: string }) {
  const tree = wordsHast(text, {
    math: false,
    breaks: false,
    escapeHtml: true,
    insights: false,
    extensions: {},
  });
  const [paragraph] = tree.children;
  if (tree.children.length !== 1 || paragraph?.type !== "element" || paragraph.tagName !== "p")
    return text;
  return (
    <ChatMarkdown
      inline
      text={text}
      cwd={undefined}
      tree={{ type: "root", children: [{ ...paragraph, tagName: "span" }] }}
    />
  );
}

export function BotCard({
  card,
  botName,
  draft,
  disabled,
  commands,
  change,
  send,
  move,
}: {
  card: BotCardRecord;
  botName: string | undefined;
  draft: Draft;
  disabled: boolean;
  commands: BotCommands;
  change: (change: Change) => void;
  send: (answer: BotCardAnswer) => void;
  move: (status: "open" | "later" | "dismissed") => void;
}) {
  const gt = useGT(),
    m = useMessages();
  const [busy, setBusy] = useState<BotCardActionKind | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const actions = {
    explain: gt`Explain`,
    describe: gt`Describe`,
    recommend: gt`Recommend`,
    visualize: gt`Visualize`,
  };
  const done = card.kind === "done";
  const open = card.status === "open";
  const locked = disabled || busy !== null;
  const article = useRef<HTMLElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const [selection, setSelection] = useState<{
    range: Range;
    text: string;
    editing: boolean;
  } | null>(null);
  const selectable = open && !locked && !selection?.editing;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track native text selections and scroll dismissal while this card can receive citations.
  useEffect(() => {
    const element = article.current;
    if (!element || !selectable) return;
    const observer = observeSelectionActions({
      element,
      getActionElement: () => toolbar.current,
      onDismiss: () => setSelection(null),
      onSelection: () => {
        const selected = window.getSelection();
        const text = selected?.toString().trim();
        if (
          !selected ||
          !text ||
          !element.contains(selected.anchorNode) ||
          !element.contains(selected.focusNode)
        ) {
          setSelection(null);
          return;
        }
        setSelection({ range: selected.getRangeAt(0).cloneRange(), text, editing: false });
      },
    });
    document.addEventListener("selectionchange", observer.selectionChanged);
    const canvas = element.closest("[data-bot-canvas]");

    const dismiss = () => {
      observer.cancel();
      setSelection(null);
    };
    canvas?.addEventListener("scroll", dismiss);
    return () => {
      document.removeEventListener("selectionchange", observer.selectionChanged);
      canvas?.removeEventListener("scroll", dismiss);
      observer.dispose();
    };
  }, [selectable]);
  const pointItems = card.items.filter((i) => i.kind === "point");
  const optionItems = card.items.filter((i) => i.kind === "option");
  const prefix = useId();
  const row = (item: BotCardRecord["items"][number], index: number) => {
    const labelId = prefix + "-option-" + index;
    const option = item.kind === "option";
    const comment = Object.hasOwn(draft.itemComments, item.id)
      ? draft.itemComments[item.id]
      : undefined;
    const save = (value: string) => change({ item: item.id, comment: value });
    const editor = {
      text: item.label,
      comment,
      onSave: save,
      onRemove: comment ? () => save("") : undefined,
    };
    return (
      <div
        key={item.id}
        className={
          option
            ? "flex flex-wrap items-start gap-2 px-3 py-3 has-checked:bg-accent/40"
            : "flex flex-wrap items-start gap-2 rounded-lg bg-muted/50 px-3 py-2"
        }
      >
        <div className="flex min-w-0 flex-1 items-start gap-2 py-0.5 select-text">
          {option &&
            card.selectionMode !== "none" &&
            (card.selectionMode === "single" ? (
              <Radio aria-labelledby={labelId} value={item.id} disabled={locked} />
            ) : (
              <Checkbox
                aria-labelledby={labelId}
                checked={draft.selectedOptionIds.includes(item.id)}
                disabled={locked}
                onCheckedChange={() => change({ option: item.id, mode: "multi" })}
              />
            ))}
          <div
            className="min-w-0 flex-1 wrap-anywhere"
            onClick={(event) => {
              if (
                !option ||
                locked ||
                card.selectionMode === "none" ||
                (event.target instanceof Element &&
                  event.target.closest("a, button, input, summary, [role=button]"))
              )
                return;
              const selected = window.getSelection();
              if (
                selected &&
                !selected.isCollapsed &&
                event.currentTarget.contains(selected.anchorNode)
              )
                return;
              change({ option: item.id, mode: card.selectionMode });
            }}
          >
            <span id={option ? labelId : undefined} className="font-medium">
              <CardInlineMarkdown text={item.label} />
            </span>{" "}
            {option && item.recommended && (
              <Badge variant="success" size="sm">{gt`Recommended`}</Badge>
            )}
            {item.description && (
              <ChatMarkdown
                text={item.description}
                cwd={undefined}
                className="mt-1 text-xs text-muted-foreground [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_strong]:text-foreground/90"
              />
            )}
          </div>
        </div>
        <BotComment {...editor}>
          <Button size="xs" variant={comment ? "secondary" : "ghost"} disabled={locked}>
            {comment ? <MessageSquareTextIcon /> : <PlusIcon />}
            {comment ? gt`Edit comment` : gt`Comment`}
          </Button>
        </BotComment>
        {comment && (
          <BotComment {...editor}>
            <button
              type="button"
              disabled={locked}
              className="basis-full truncate border-s-2 border-primary/40 ps-2 text-start text-xs text-muted-foreground hover:text-foreground"
            >
              “{comment}”
            </button>
          </BotComment>
        )}
      </div>
    );
  };
  const items = optionItems.length > 0 && (
    <div className="divide-y overflow-hidden rounded-lg border">{optionItems.map(row)}</div>
  );
  const date = new Date(card.updatedAt).toISOString();
  const run = async (action: BotCardActionKind) => {
    setBusy(action);
    const result = await commands.action({ cardId: card.id, action });
    if (result) setExpanded(result.enrichment.id);
    setBusy(null);
  };
  return (
    <article
      ref={article}
      id={"bot-card-" + card.id}
      tabIndex={-1}
      className="min-w-0 space-y-3 rounded-xl border bg-card p-4 text-sm text-card-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <header className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <CardKind kind={card.kind} />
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
        <span className="ms-auto" />
        {done && open && answerFor(draft, card.kind)?.action === "ack" && (
          <Button
            size="xs"
            disabled={locked}
            onClick={() => send({ action: "ack" })}
          >{gt`Ack`}</Button>
        )}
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
      <h2 id={prefix} className="font-semibold wrap-anywhere" dir="auto">
        <CardInlineMarkdown text={card.title} />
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
          {pointItems.length > 0 && (
            <section className="space-y-2">
              <h3 className="text-xs font-medium text-muted-foreground">{gt`Assumptions & notes`}</h3>
              {pointItems.map(row)}
            </section>
          )}
          {pointItems.length > 0 && items && (
            <h3 className="text-xs font-medium text-muted-foreground">
              {card.selectionMode === "multi" ? gt`Choose options` : gt`Choose an option`}
            </h3>
          )}
          {card.selectionMode === "single" && items ? (
            <RadioGroup
              aria-labelledby={prefix}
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
                  <>
                    <HtmlRenderFrame html={extra.content} title={card.title} />
                    <details>
                      <summary className="cursor-pointer text-xs text-muted-foreground">{gt`Text`}</summary>
                      <p className="mt-2 whitespace-pre-wrap wrap-anywhere">
                        {enrichmentText(extra.content)}
                      </p>
                    </details>
                  </>
                ) : (
                  <ChatMarkdown text={extra.content} cwd={undefined} />
                ))}
            </details>
          ))}
        </>
      )}
      {selectable && selection && (
        <AssistantSelectionMenu
          ref={(node) => {
            toolbar.current = node;
            if (!node) return;
            const rect = selection.range.getBoundingClientRect();
            const { x, y } = resolveSelectionToolbarPosition({
              selection: rect,
              anchorLeft: rect.left,
              size: node.getBoundingClientRect(),
              bounds: node.closest("[data-bot-canvas]")?.getBoundingClientRect() ?? rect,
              viewport: { width: window.innerWidth, height: window.innerHeight },
            });
            node.style.left = x + "px";
            node.style.top = y + "px";
          }}
          tooLong={false}
          onAskInSideChat={undefined}
          dismiss={() => setSelection(null)}
          onCite={() => {
            setSelection({ ...selection, editing: true });
            window.getSelection()?.removeAllRanges();
          }}
        />
      )}
      {selection?.editing && (
        <BotComment
          anchor={selection.range}
          text={selection.text}
          onClose={() => setSelection(null)}
          onSave={(comment) =>
            change({ citation: { id: randomUUID(), text: selection.text, comment } })
          }
        />
      )}
    </article>
  );
}
function CardKind({ kind }: { kind: BotCardRecord["kind"] }) {
  const gt = useGT();
  const labels = {
    blocker: gt`Blocker`,
    decision: gt`Decision`,
    question: gt`Question`,
    done: gt`Done`,
  };
  return (
    <Badge variant={kind === "done" ? "success" : kind === "blocker" ? "warning" : "info"}>
      {labels[kind]}
    </Badge>
  );
}

// The opaque sandbox keeps selections inside the frame. Expose inert text for citations.
function enrichmentText(html: string) {
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const node of template.content.querySelectorAll("script,style,title,noscript"))
    node.remove();
  for (const block of template.content.querySelectorAll("p,div,li,br,h1,h2,h3,h4,h5,h6,tr"))
    block.after("\n");
  return template.content.textContent?.trim();
}
