import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { BotCardRecord, BotCardActionKind, BotCardAnswer } from "@t3tools/contracts/bots";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { EllipsisIcon, MessageSquareTextIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import type { BotCommands } from "../../state/bots";
import ChatMarkdown from "../ChatMarkdown";
import { HtmlRenderFrame } from "../chat/HtmlRenderFrame";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Checkbox } from "../ui/checkbox";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { type Draft, type Change } from "./botCards.logic";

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
  const pointItems = card.items.filter((i) => i.kind === "point");
  const optionItems = card.items.filter((i) => i.kind === "option");
  const row = (item: BotCardRecord["items"][number]) => {
    const option = item.kind === "option";
    const quoted = draft.quoted.includes(item.id);
    return (
      <div
        key={item.id}
        className={
          option
            ? "flex items-start gap-2 px-3 py-3 has-checked:bg-accent/40"
            : "flex items-start gap-2 rounded-lg bg-muted/50 px-3 py-2"
        }
      >
        <label className="flex min-w-0 flex-1 items-start gap-2 py-0.5">
          {option &&
            card.selectionMode !== "none" &&
            (card.selectionMode === "single" ? (
              <Radio value={item.id} disabled={locked} />
            ) : (
              <Checkbox
                checked={draft.selectedOptionIds.includes(item.id)}
                disabled={locked}
                onCheckedChange={() => change({ option: item.id, mode: "multi" })}
              />
            ))}
          <span className="min-w-0 wrap-anywhere">
            <span className="font-medium">{item.label}</span>{" "}
            {option && item.recommended && (
              <Badge variant="success" size="sm">{gt`Recommended`}</Badge>
            )}
            {item.description && (
              <span className="mt-0.5 block text-xs text-muted-foreground">{item.description}</span>
            )}
          </span>
        </label>
        <Button
          size="xs"
          variant={quoted ? "secondary" : "ghost"}
          disabled={locked}
          aria-pressed={quoted}
          onClick={() => change({ quote: item.id })}
        >
          {quoted ? <MessageSquareTextIcon /> : <PlusIcon />}
          {gt`Comment`}
        </Button>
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
        {done && open && (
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
        </>
      )}
    </article>
  );
}
export function CardKind({ kind }: { kind: BotCardRecord["kind"] }) {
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
