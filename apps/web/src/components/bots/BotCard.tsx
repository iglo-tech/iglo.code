import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { BotCardSnooze, BotCardWakeTime, type CardMove } from "./BotCardSnooze";
import { inlineCardSource, plainCardText } from "./botCardText";
import { randomUUID } from "../../lib/utils";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  isStuckSetupCard,
  stuckCardRunId,
  type BotCardRecord,
  type BotCardActionKind,
} from "@t3tools/contracts/bots";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EllipsisIcon,
  PlusIcon,
  RotateCcwIcon,
  MessagesSquareIcon,
} from "lucide-react";
import { BotModelPicker } from "./BotPickers";
import { BotComment, type CommentFocus } from "./BotComment";
import { observeSelectionActions } from "~/lib/selectionActions";
import { Fragment, useId, useRef, useEffect, useState } from "react";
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
import { answerFor, canAckCard, type Draft, type Change, type Note } from "./botCards.logic";

function CardInlineMarkdown({
  text,
  threadRef,
  cwd,
}: {
  text: string;
  threadRef: ReturnType<typeof scopeThreadRef>;
  cwd: string | undefined;
}) {
  const source = inlineCardSource(text);
  const tree = wordsHast(source, {
    math: false,
    breaks: false,
    escapeHtml: true,
    insights: false,
    extensions: {},
  });
  const [paragraph] = tree.children;
  if (tree.children.length !== 1 || paragraph?.type !== "element" || paragraph.tagName !== "p")
    return plainCardText(text);
  return (
    <ChatMarkdown
      inline
      text={source}
      threadRef={threadRef}
      cwd={cwd}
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
  acknowledge,
  move,
}: {
  card: BotCardRecord;
  botName: string | undefined;
  draft: Draft;
  disabled: boolean;
  commands: BotCommands;
  change: (change: Change) => void;
  acknowledge: (() => void) | undefined;
  move: CardMove;
}) {
  const gt = useGT(),
    m = useMessages();
  const threadRef = scopeThreadRef(card.environmentId, card.threadId);
  const threadShell = useQuietThreadShell(threadRef);
  const project = useProject(
    threadShell ? scopeProjectRef(threadShell.environmentId, threadShell.projectId) : null,
  );
  const cwd = threadShell?.worktreePath ?? project?.workspaceRoot;
  const [busy, setBusy] = useState<BotCardActionKind | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showContext, setShowContext] = useState(false);
  const [model, setModel] = useState<ModelSelection | null>(null);
  const [retrying, setRetrying] = useState(false);
  const actions = {
    explain: gt`Explain`,
    describe: gt`Describe`,
    recommend: gt`Recommend`,
    visualize: gt`Visualize`,
  };
  const canAck = canAckCard(card.kind, card.selectionMode);
  const open = card.status === "open";
  const locked = disabled || busy !== null;
  const article = useRef<HTMLElement>(null);
  const cite = useRef<HTMLDivElement>(null);
  const focusRef = useRef<CommentFocus>(null);
  const [selection, setSelection] = useState<{ source: string; text: string } | null>(null);
  const selectable = open && !locked;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Track native text selections while this card can receive citations.
  useEffect(() => {
    const element = article.current;
    if (!element || !selectable) return;
    const observer = observeSelectionActions({
      element,
      getActionElement: () => cite.current,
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
        const source =
          selected.anchorNode?.parentElement?.closest<HTMLElement>("[data-cite-source]")?.dataset
            .citeSource;
        setSelection(source ? { source, text } : null);
      },
    });
    document.addEventListener("selectionchange", observer.selectionChanged);
    return () => {
      document.removeEventListener("selectionchange", observer.selectionChanged);
      observer.dispose();
    };
  }, [selectable]);
  const start = (note: Note) => {
    focusRef.current = { id: note.id, start: note.comment.length, end: note.comment.length };
    change({ note });
  };
  const editor = (note: Note) => (
    <BotComment
      key={note.id}
      note={note}
      change={change}
      disabled={locked}
      focusRef={focusRef}
      onEdit={start}
    />
  );
  const feedback = (source: string) => (
    <>
      {selectable && selection?.source === source && (
        <div ref={cite} className="basis-full">
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              setSelection(null);
              window.getSelection()?.removeAllRanges();
              start({ id: randomUUID(), ...selection, comment: "", previous: null });
            }}
          >{gt`Cite`}</Button>
        </div>
      )}
      {draft.notes.filter((n) => "source" in n && n.source === source).map(editor)}
    </>
  );
  const pointItems = card.items.filter((i) => i.kind === "point");
  const optionItems = card.items.filter((i) => i.kind === "option");
  const pinnedPoints = optionItems.length
    ? pointItems.filter((point) =>
        draft.notes.some((note) =>
          "item" in note ? note.item === point.id : note.source === "item:" + point.id,
        ),
      )
    : pointItems;
  const contextCount = pointItems.length - pinnedPoints.length;
  const prefix = useId();
  const row = (item: BotCardRecord["items"][number], index: number) => {
    const labelId = prefix + "-option-" + index;
    const option = item.kind === "option";
    const comment = draft.notes.find((n) => "item" in n && n.item === item.id);
    const source = "item:" + item.id;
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
            data-cite-source={source}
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
              <CardInlineMarkdown text={item.label} threadRef={threadRef} cwd={cwd} />
            </span>{" "}
            {option && item.recommended && (
              <Badge variant="success" size="sm">{gt`Recommended`}</Badge>
            )}
            {item.description && (
              <ChatMarkdown
                text={item.description}
                threadRef={threadRef}
                cwd={cwd}
                className="mt-1 text-xs text-muted-foreground [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_strong]:text-foreground/90"
              />
            )}
          </div>
        </div>
        {comment ? (
          editor(comment)
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={locked}
            onClick={() =>
              start({
                id: randomUUID(),
                item: item.id,
                label: plainCardText(item.label),
                comment: "",
                previous: null,
              })
            }
          >
            <PlusIcon />
            {gt`Comment`}
          </Button>
        )}
        {feedback(source)}
      </div>
    );
  };
  const items = optionItems.length > 0 && (
    <div
      className="divide-y overflow-hidden rounded-lg border"
      onKeyDown={(event) => {
        if (
          event.key.startsWith("Arrow") &&
          event.target instanceof Element &&
          !event.target.closest('[role="radio"]')
        )
          event.stopPropagation();
      }}
    >
      {optionItems.map(row)}
    </div>
  );
  const date = new Date(card.updatedAt).toISOString();
  const run = async (action: BotCardActionKind) => {
    setBusy(action);
    const result = await commands.action({ cardId: card.id, action });
    if (result) setExpanded(result.enrichment.id);
    setBusy(null);
  };
  const retry = async () => {
    setRetrying(true);
    await commands.answer({
      cardId: card.id,
      answer: {},
      resume: model === null ? {} : { modelSelection: model },
    });
    setRetrying(false);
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
        {card.status === "later" && <BotCardWakeTime card={card} />}
        <Link
          to="/$environmentId/$threadId"
          params={buildThreadRouteParams(scopeThreadRef(card.environmentId, card.threadId))}
          className="ms-auto grid size-6 place-items-center rounded-md hover:bg-muted hover:text-foreground"
          aria-label={gt`Open thread`}
          title={gt`Open thread`}
        >
          <MessagesSquareIcon className="size-3.5" />
        </Link>
        {canAck &&
          open &&
          acknowledge &&
          answerFor(draft, card.kind, false, card.selectionMode)?.action === "ack" && (
            <Button size="xs" disabled={locked} onClick={acknowledge}>{gt`Ack`}</Button>
          )}
        <Menu>
          <MenuTrigger
            disabled={locked}
            render={<Button variant="ghost" size="icon-xs" aria-label={gt`More actions`} />}
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup align="end">
            {open || card.status === "later" ? (
              <BotCardSnooze card={card} move={move} />
            ) : (
              <MenuItem onClick={() => move({ status: "open" })}>{gt`Move back to Open`}</MenuItem>
            )}
            {card.status !== "dismissed" && (
              <MenuItem onClick={() => move({ status: "dismissed" })}>{gt`Dismiss`}</MenuItem>
            )}
          </MenuPopup>
        </Menu>
      </header>
      <h2 data-cite-source="title" id={prefix} className="font-semibold wrap-anywhere" dir="auto">
        <CardInlineMarkdown text={card.title} threadRef={threadRef} cwd={cwd} />
      </h2>
      {open && feedback("title")}
      {card.body && (
        <div data-cite-source="body">
          <ChatMarkdown text={card.body} threadRef={threadRef} cwd={cwd} />
        </div>
      )}
      {open && feedback("body")}
      {!open ? (
        <Button
          size="xs"
          variant="outline"
          disabled={locked}
          onClick={() => move({ status: "open" })}
        >
          {card.status === "later"
            ? gt({ context: "verb, thread action" })`Unsnooze`
            : gt`Move back to Open`}
        </Button>
      ) : (
        <>
          {pointItems.length > 0 && (
            <div className="space-y-2">
              {contextCount > 0 && (
                <Button
                  size="xs"
                  variant="ghost-muted"
                  aria-expanded={showContext}
                  aria-controls={prefix + "-context"}
                  onClick={() => setShowContext(!showContext)}
                >
                  {showContext ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  {gt`Additional context (${{ count: contextCount }})`}
                </Button>
              )}
              <div id={prefix + "-context"} className="space-y-2">
                {(showContext ? pointItems : pinnedPoints).map(row)}
              </div>
            </div>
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
          {stuckCardRunId(card) !== undefined && (
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={locked || retrying} onClick={() => void retry()}>
                {retrying ? <Spinner /> : <RotateCcwIcon />}
                {gt`Retry`}
              </Button>
              {!isStuckSetupCard(card) && (
                <BotModelPicker
                  role="worker"
                  machine={card.environmentId}
                  value={model}
                  onChange={setModel}
                  emptyLabel={gt`Choose another model`}
                />
              )}
            </div>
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
            <Fragment key={extra.id}>
              <details
                data-cite-source={"extra:" + extra.id}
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
                      <HtmlRenderFrame html={extra.content} title={plainCardText(card.title)} />
                      <details>
                        <summary className="cursor-pointer text-xs text-muted-foreground">{gt`Text`}</summary>
                        <p className="mt-2 whitespace-pre-wrap wrap-anywhere">
                          {enrichmentText(extra.content)}
                        </p>
                      </details>
                    </>
                  ) : (
                    <ChatMarkdown text={extra.content} threadRef={threadRef} cwd={cwd} />
                  ))}
              </details>
              {feedback("extra:" + extra.id)}
            </Fragment>
          ))}
        </>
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
    reply: gt({ context: "noun, informational bot response" })`Reply`,
    done: gt`Done`,
  };
  return (
    <Badge
      variant={
        kind === "done"
          ? "success"
          : kind === "blocker"
            ? "warning"
            : kind === "reply"
              ? "secondary"
              : "info"
      }
    >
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
