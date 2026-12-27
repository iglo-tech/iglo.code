import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { useQuietThreadShells } from "../../state/entities";
import { selectWorkingBotThreads } from "./sidebarBots.logic";
import type { BotCardAnswer, BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT, useMessages, part, plural } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CheckCircle2Icon,
  PanelRightIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import { useState, useRef } from "react";
import { useBots } from "../../state/bots";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Spinner } from "../ui/spinner";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotConfigDialog } from "./BotConfigDialog";
import { BotCard, CardKind } from "./BotCard";
import { cardsFor, changeDraft, emptyDraft, type Change, type Draft } from "./botCards.logic";
import { BotComposer } from "./BotComposer";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";

export function BotDashboardPage({ botId }: { botId?: string }) {
  const data = useBots();
  const workingThreads = useQuietThreadShells(false);
  return <Dashboard workingThreads={workingThreads} key={botId} data={data} botId={botId} />;
}
export function Dashboard({
  data,
  botId,
  workingThreads = [],
}: {
  data: ReturnType<typeof useBots>;
  botId?: string | undefined;
  workingThreads?: readonly EnvironmentThreadShell[];
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bots, cards, commands, canEdit, error, unavailable, loading } = data;
  const active = bots.filter((bot) => !bot.archived);
  const archived = bots.filter((bot) => bot.archived);
  const bot = bots.find((b) => b.id === botId);
  const [config, setConfig] = useState<BotRecord | null | undefined>();
  const m = useMessages();
  const ids = new Set(active.filter((b) => !botId || botId === b.id).map((b) => b.id));
  const working = selectWorkingBotThreads(workingThreads, ids);
  const [expanded, setExpanded] = useState(true);
  const lists = {
    open: cardsFor(cards, "open", ids),
    later: cardsFor(cards, "later", ids),
    dismissed: cardsFor(cards, "dismissed", ids),
  };
  const [tab, setTab] = useState<keyof typeof lists>("open");
  const [selection, setSelection] = useState<string>();
  const [sheet, setSheet] = useState(false);
  const [sending, setSending] = useState(false);
  const [detached, setDetached] = useState(false);
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const queue = lists[tab];
  const card = queue.find((c) => c.id === selection) ?? queue[0];
  const owner = bot ?? active.find((b) => b.id === card?.botId);
  const reply = tab === "open" && !detached ? card : undefined;
  const draft = drafts.get(card?.id ?? "") ?? emptyDraft;
  const change = (input: Change) => {
    if (!card) return;
    setDetached(false);
    setSelection(card.id);
    setDrafts((prev) =>
      new Map(prev).set(card.id, changeDraft(prev.get(card.id) ?? emptyDraft, input)),
    );
    if ("quote" in input) requestAnimationFrame(() => editorRef.current?.focusAtEnd());
  };
  const select = (next: BotCardRecord) => {
    setTab(next.status === "later" || next.status === "dismissed" ? next.status : "open");
    setSelection(next.id);
    setDetached(false);
    setSheet(false);
  };
  const advance = () => {
    if (!card) return;
    setSelection(queue[queue.indexOf(card) + 1]?.id);
    setDetached(false);
  };
  const move = async (status: keyof typeof lists) => {
    if (!card || sending) return;
    setSending(true);
    const result = await commands.status({ cardId: card.id, status });
    setSending(false);
    if (result) advance();
  };
  const send = async (answer: BotCardAnswer) => {
    if (!card || sending) return;
    setSending(true);
    const result = await commands.answer({ cardId: card.id, answer });
    setSending(false);
    if (result) {
      setDrafts((prev) => {
        const next = new Map(prev);
        next.delete(card.id);
        return next;
      });
      advance();
    }
  };
  const panel = (
    <>
      <div className="flex flex-wrap items-center gap-1 border-b p-3">
        <Button
          size="sm"
          variant={tab === "open" ? "secondary" : "ghost"}
          onClick={() => {
            setTab("open");
            setSelection(undefined);
            setDetached(false);
          }}
        >
          {gt`Needs you`}
          <Badge variant="outline">{lists.open.length}</Badge>
        </Button>
        {(["later", "dismissed"] as const).map((status) => {
          const count = lists[status].length;
          return count || status === tab ? (
            <Button
              key={status}
              size="xs"
              variant={tab === status ? "secondary" : "ghost"}
              onClick={() => {
                setTab(status);
                setSelection(undefined);
                setDetached(false);
              }}
            >
              {status === "later" ? gt`Later (${{ count }})` : gt`Dismissed (${{ count }})`}
            </Button>
          ) : null;
        })}
      </div>
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
        {queue.map((item) => {
          const date = new Date(item.updatedAt).toISOString();
          return (
            <button
              key={item.id}
              type="button"
              aria-current={card === item}
              disabled={sending}
              className="block w-full space-y-1.5 rounded-lg border border-transparent px-3 py-2.5 text-start text-sm hover:bg-muted aria-current:border-border aria-current:bg-card aria-current:shadow-xs"
              onClick={() => select(item)}
            >
              <span className="flex items-center justify-between gap-2">
                <CardKind kind={item.kind} />
                <time className="text-xs text-muted-foreground" dateTime={date}>
                  {formatRelativeTimeLabel(date, m)}
                </time>
              </span>
              <span className="line-clamp-2 font-medium wrap-anywhere">{item.title}</span>
              {!botId && (
                <span className="block truncate text-xs text-muted-foreground">
                  {active.find((b) => b.id === item.botId)?.name}
                </span>
              )}
            </button>
          );
        })}
        {!queue.length && (
          <p className="py-8 text-center text-sm text-muted-foreground">{gt`Nothing waiting`}</p>
        )}
        {!botId && archived.length > 0 && (
          <details className="border-t p-2 text-sm">
            <summary className="cursor-pointer text-muted-foreground">{gt`Archived`}</summary>
            {archived.map((b) => (
              <Button
                key={b.id}
                variant="ghost"
                disabled={!canEdit}
                onClick={() => {
                  setSheet(false);
                  setConfig(b);
                }}
              >
                {b.name}
              </Button>
            ))}
          </details>
        )}
      </div>
      <section className="mt-auto flex max-h-[45%] shrink-0 flex-col border-t">
        <button
          type="button"
          className="flex items-center gap-2 px-4 py-3 text-xs font-medium hover:bg-muted"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? (
            <ChevronDownIcon className="size-3.5" />
          ) : (
            <ChevronRightIcon className="size-3.5" />
          )}
          {gt`Working`}
          <Badge size="sm" variant="outline">
            {working.length}
          </Badge>
        </button>
        {expanded && (
          <div className="min-h-0 overflow-y-auto px-4 pb-3">
            {!working.length && <p className="text-xs text-muted-foreground">{gt`Idle`}</p>}
            {working.map(
              ({
                thread,
                updatedAt,
                botId: ownerId,
                activeChildCount: count,
                activeChildTitles,
              }) => {
                const children =
                  count === 1 && activeChildTitles[0]
                    ? activeChildTitles[0]
                    : count
                      ? gt`${plural({ count }, { one: part`${{ count }} subagent`, other: part`${{ count }} subagents` })}`
                      : null;
                return (
                  <div
                    key={thread.environmentId + ":" + thread.id}
                    className="flex items-start gap-2 py-1.5"
                  >
                    <span className="mt-1 text-primary">
                      <Spinner size="xs" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <SharedTooltipTrigger
                        render={<span className="block truncate text-sm font-medium" />}
                        label={thread.title}
                      >
                        {thread.title}
                      </SharedTooltipTrigger>
                      <div className="flex gap-2 text-xs text-muted-foreground">
                        <span className="min-w-0 flex-1 truncate">
                          {[!botId && active.find((b) => b.id === ownerId)?.name, children]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        <time className="shrink-0" dateTime={updatedAt}>
                          {formatRelativeTimeLabel(updatedAt, m)}
                        </time>
                      </div>
                    </div>
                  </div>
                );
              },
            )}
          </div>
        )}
      </section>
    </>
  );
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader className="border-b">
        {botId && (
          <Link
            className="shrink-0 text-xs text-muted-foreground hover:underline"
            to="/bots"
          >{gt`All Bots`}</Link>
        )}
        <h1 className="truncate text-sm font-medium">
          {bot?.name ?? (botId ? gt`Bots` : gt`All Bots`)}
        </h1>
        <div className="ms-auto flex items-center">
          <div className="md:hidden">
            <Button
              variant="ghost"
              size="sm"
              aria-label={gt`Needs you`}
              onClick={() => setSheet(true)}
            >
              <PanelRightIcon />
              {lists.open.length}
            </Button>
          </div>
          {canEdit &&
            !error &&
            (bot ? (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt`Settings`}
                onClick={() => setConfig(bot)}
              >
                <SettingsIcon />
              </Button>
            ) : (
              !botId && (
                <Button size="sm" onClick={() => setConfig(null)}>
                  <PlusIcon />
                  {gt`New bot`}
                </Button>
              )
            ))}
        </div>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div key={card?.id} className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
            <div className="mx-auto max-w-3xl px-4 py-5 text-sm">
              {unavailable ? (
                <p>
                  {gt`Enroll this server in Fleet with workerd and fleet.json to use bots.`}{" "}
                  <a
                    className="underline"
                    href="https://github.com/iglo-tech/iglo.code/tree/main/infra/fleet-settings#readme"
                    target="_blank"
                    rel="noreferrer"
                  >{gt`Fleet setup`}</a>
                </p>
              ) : error ? (
                <p role="alert">{error}</p>
              ) : loading ? (
                <Spinner />
              ) : botId && !bot ? (
                <p>{gt`Bot not found`}</p>
              ) : bot?.archived ? (
                <div className="flex flex-wrap items-center gap-3">
                  <p className="text-muted-foreground">{gt`This bot is archived.`}</p>
                  {canEdit && (
                    <Button
                      variant="outline"
                      onClick={() => setConfig(bot)}
                    >{gt`Bot settings`}</Button>
                  )}
                </div>
              ) : card ? (
                <BotCard
                  card={card}
                  botName={bot ? undefined : owner?.name}
                  draft={reply ? draft : emptyDraft}
                  disabled={!canEdit || sending}
                  commands={commands}
                  change={change}
                  move={move}
                  send={send}
                />
              ) : (
                <p className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
                  <CheckCircle2Icon className="size-4" />
                  {gt`All clear. Nothing needs your attention`}
                </p>
              )}
            </div>
          </div>
          {owner && !owner.archived && canEdit && !error && (bot || reply) && (
            <BotComposer
              key={owner.id}
              bot={owner}
              editorRef={editorRef}
              card={reply}
              open={lists.open.filter((c) => c.botId === owner.id)}
              draft={draft}
              change={change}
              commands={commands}
              sending={sending}
              send={send}
              select={select}
              detach={() => setDetached(true)}
              allowIntake={!!bot}
            />
          )}
        </div>
        <aside className="hidden w-72 shrink-0 flex-col border-s bg-muted/20 md:flex lg:w-80">
          {panel}
        </aside>
        <Sheet open={sheet} onOpenChange={setSheet}>
          <SheetPopup side="right">
            <SheetTitle className="sr-only">{gt`Needs you`}</SheetTitle>
            {panel}
          </SheetPopup>
        </Sheet>
      </div>
      {config !== undefined && (
        <BotConfigDialog
          bots={bots}
          bot={config}
          commands={commands}
          close={(saved) => {
            setConfig(undefined);
            if (saved?.archived) {
              void navigate({ to: "/bots" });
            } else if (saved) void navigate({ to: "/bots/$botId", params: { botId: saved.id } });
          }}
        />
      )}
    </SidebarInset>
  );
}
