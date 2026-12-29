import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { buildThreadRouteParams } from "../../threadRoutes";
import { textDirection } from "~/textDirection";
import { useDestinationThreadShells } from "../../state/entities";
import type { CardMove } from "./BotCardSnooze";
import { plainCardText } from "./botCardText";
import type { BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckCircle2Icon, MessagesSquareIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { useState, useRef, useEffect } from "react";
import { useBots, useBotThreads } from "../../state/bots";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Spinner } from "../ui/spinner";
import { BotConfigDialog } from "./BotConfigDialog";
import { BotCard } from "./BotCard";
import {
  cardsFor,
  answerFor,
  availableChoices,
  draftForCard,
  emptyDraft,
  type Change,
} from "./botCards.logic";
import { useBotDraft } from "./useBotDraft";
import { BotComposer } from "./BotComposer";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { Menu, MenuTrigger, MenuItem, MenuPopup } from "../ui/menu";

function BotThreadsMenu({ botId, cards }: { botId: string; cards: readonly BotCardRecord[] }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const fleet = useBotThreads(botId, open);
  const shells = useDestinationThreadShells(open);
  const rows = new Map<string, Pick<BotCardRecord, "title" | "environmentId" | "threadId">>();
  if (open) {
    for (const thread of fleet.data?.threads ?? [])
      rows.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId)), thread);
    for (const thread of shells)
      if (thread.botId === botId && thread.handoff?.state !== "departed")
        rows.set(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), {
          ...thread,
          threadId: thread.id,
        });
    for (const card of cards)
      if (card.botId === botId) {
        const key = scopedThreadKey(scopeThreadRef(card.environmentId, card.threadId));
        if (!rows.has(key)) rows.set(key, card);
      }
  }
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger render={<Button size="xs" variant="ghost" aria-label={gt`Threads`} />}>
        <MessagesSquareIcon />
        <span className="hidden sm:inline">{gt`Threads`}</span>
      </MenuTrigger>
      <MenuPopup align="end">
        {Array.from(rows, ([key, thread]) => (
          <MenuItem
            key={key}
            render={
              <Link
                to="/$environmentId/$threadId"
                params={buildThreadRouteParams(
                  scopeThreadRef(thread.environmentId, thread.threadId),
                )}
              />
            }
          >
            <span className="truncate" dir={textDirection(thread.title)}>
              {thread.title}
            </span>
          </MenuItem>
        ))}
        {rows.size === 0 && (
          <MenuItem disabled>
            {fleet.error ?? (fleet.isPending ? <Spinner size="xs" /> : gt`No threads found`)}
          </MenuItem>
        )}
      </MenuPopup>
    </Menu>
  );
}

type DashboardProps = { botId?: string; selectedCardId?: string | undefined };
export function BotDashboardPage(props: DashboardProps) {
  const data = useBots();
  return <Dashboard key={JSON.stringify([data.draftScope, props.botId])} data={data} {...props} />;
}
export function Dashboard({
  data,
  botId,
  selectedCardId,
}: DashboardProps & { data: ReturnType<typeof useBots> }) {
  const gt = useGT();
  const navigate = useNavigate();
  const router = useRouter();
  const location = useLocation();
  const {
    bots,
    cards,
    commands,
    canEdit,
    error,
    schemaError,
    pageBehindVersion,
    unavailable,
    loading,
  } = data;
  const active = bots.filter((bot) => !bot.archived);
  const archived = bots.filter((bot) => bot.archived);
  const bot = bots.find((b) => b.id === botId);
  const [config, setConfig] = useState<BotRecord | null | undefined>();

  const ids = new Set(active.filter((b) => !botId || botId === b.id).map((b) => b.id));
  const lists = {
    open: cardsFor(cards, "open", ids),
    later: cardsFor(cards, "later", ids),
    dismissed: cardsFor(cards, "dismissed", ids),
  };
  const [moving, setMoving] = useState(false);
  const [view, setView] = useState({
    route: selectedCardId,
    id: lists.open[0]?.id,
    task: false,
    implicitTask: false,
  });
  const sameRoute = view.route === selectedCardId;
  const setDetached = (task: boolean) => {
    if (task !== view.task || view.implicitTask) setView({ ...view, task, implicitTask: false });
  };
  const canvas = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const card =
    lists.open.find((c) => c.id === selectedCardId) ??
    lists.later.find((c) => c.id === selectedCardId) ??
    lists.dismissed.find((c) => c.id === selectedCardId) ??
    (sameRoute ? lists.open.find((c) => c.id === view.id) : undefined) ??
    lists.open[0];
  const owner = bot ?? active.find((b) => b.id === card?.botId);
  const response = useBotDraft(data.draftScope, card?.botId, card?.id);
  const task = useBotDraft(data.draftScope, owner?.id, undefined, () => {
    setView((current) => (current.task ? { ...current, task: false } : current));
  });
  const pin = selectedCardId !== undefined && selectedCardId === view.id;
  const implicitTask =
    (!!task.draft.freeText || !!task.images.length || task.preparing) &&
    (!card || (view.implicitTask && (sameRoute || pin)));
  if (!loading && (!sameRoute || view.id !== card?.id || implicitTask !== view.implicitTask)) {
    setView({
      route: selectedCardId,
      id: card?.id,
      task: (sameRoute || pin) && view.task,
      implicitTask,
    });
  }
  const reply = card?.status === "open" && !view.task && !implicitTask ? card : undefined;
  const leaving = useRef<string | undefined>(undefined);
  const openId = card?.status === "open" ? card.id : undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep the sidebar and reload on the displayed card without adding a history entry.
  useEffect(() => {
    if (leaving.current !== openId) leaving.current = undefined;
    if (
      loading ||
      error ||
      unavailable ||
      !openId ||
      openId === selectedCardId ||
      response.answered
    )
      return;
    if (
      leaving.current === openId ||
      router.latestLocation.href !== location.href ||
      location.search.card !== selectedCardId
    )
      return;
    const target = botId
      ? { to: "/bots/$botId" as const, params: { botId } }
      : { to: "/bots" as const };
    if (router.buildLocation(target).pathname !== location.pathname) return;
    void navigate({ ...target, search: { card: openId }, replace: true, resetScroll: false });
  }, [
    botId,
    loading,
    error,
    unavailable,
    openId,
    selectedCardId,
    response.answered,
    router,
    location,
    navigate,
  ]);
  const draft = card && canEdit ? draftForCard(response.draft, card) : emptyDraft;
  const sending = moving || response.sending || task.sending;
  const change = (input: Change) => {
    if (!card || sending) return;
    setDetached(false);
    response.change(input);
  };
  const select = (next?: BotCardRecord, replace = false) => {
    leaving.current = next ? undefined : card?.id;
    setDetached(false);
    const search = next ? { card: next.id } : {};
    if (botId) void navigate({ to: "/bots/$botId", params: { botId }, search, replace });
    else void navigate({ to: "/bots", search, replace });
  };
  const advance = () => {
    if (!card) return;
    select(
      lists.open[lists.open.indexOf(card) + 1] ?? lists.open.find((c) => c.id !== card.id),
      true,
    );
  };
  const move: CardMove = async (input) => {
    if (!card || sending) return;
    const current = canvas.current;
    setMoving(true);
    const result = await commands
      .status({ cardId: card.id, ...input })
      .finally(() => setMoving(false));
    if (result && current?.isConnected) {
      if (input.status === "open" || (input.status === "later" && card.status === "later"))
        select(card, true);
      else advance();
    }
  };
  const send = async () => {
    if (!card || sending || !canEdit) return;
    const current = canvas.current;
    const result = await response.submit(async (latest) => {
      if (availableChoices(latest, card).length !== latest.selectedOptionIds.length) return null;
      const answer = answerFor(
        draftForCard(latest, card),
        card.kind,
        !!response.images.length,
        card.selectionMode,
      );
      if (!answer) return null;
      const saved = await commands.answer({
        cardId: card.id,
        answer,
        ...(response.images.length ? { images: response.images } : {}),
      });
      return saved?.card.id === card.id &&
        saved.card.botId === card.botId &&
        saved.card.status === "answered"
        ? saved
        : null;
    });
    if (result && current?.isConnected) advance();
  };
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader className="gap-1 border-b sm:gap-3">
        {botId && (
          <Link
            className="hidden shrink-0 sm:block text-xs text-muted-foreground hover:underline"
            to="/bots"
          >{gt`All Bots`}</Link>
        )}
        <h1 className="truncate text-sm font-medium">
          {bot?.name ?? (botId ? gt`Bots` : gt`All Bots`)}
        </h1>
        {bot?.projectRepo && (
          <span className="hidden truncate text-xs text-muted-foreground sm:block">
            {bot.projectRepo}
          </span>
        )}
        <Badge variant="outline">{lists.open.length}</Badge>
        <div className="ms-auto flex min-w-0 items-center gap-1 overflow-x-auto">
          {bot && <BotThreadsMenu botId={bot.id} cards={cards} />}
          {lists.dismissed.length > 0 && (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="ghost" />}>
                {gt`Dismissed (${{ count: lists.dismissed.length }})`}
              </MenuTrigger>
              <MenuPopup align="end">
                {lists.dismissed.map((item) => (
                  <MenuItem key={item.id} disabled={sending} onClick={() => select(item)}>
                    <span className="truncate">{plainCardText(item.title)}</span>
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
          {!botId && archived.length > 0 && (
            <Menu>
              <MenuTrigger
                render={<Button size="xs" variant="ghost" />}
              >{gt`Archived`}</MenuTrigger>
              <MenuPopup align="end">
                {archived.map((b) => (
                  <MenuItem key={b.id} disabled={!canEdit} onClick={() => setConfig(b)}>
                    {b.name}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          )}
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
      <div
        data-bot-canvas
        ref={canvas}
        key={"canvas:" + response.key}
        className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both"
      >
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
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert">
                {schemaError && pageBehindVersion !== null
                  ? gt`iglo.code ${{ version: pageBehindVersion }} is installed. Reload to use it.`
                  : error}
              </p>
              {(schemaError || pageBehindVersion !== null) && (
                <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
                  {gt`Reload`}
                </Button>
              )}
            </div>
          ) : loading ? (
            <Spinner />
          ) : botId && !bot ? (
            <p>{gt`Bot not found`}</p>
          ) : bot?.archived ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-muted-foreground">{gt`This bot is archived.`}</p>
              {canEdit && (
                <Button variant="outline" onClick={() => setConfig(bot)}>{gt`Bot settings`}</Button>
              )}
            </div>
          ) : card ? (
            <BotCard
              card={card}
              botName={bot ? undefined : owner?.name}
              draft={draft}
              disabled={!canEdit || sending || response.answered}
              commands={commands}
              change={change}
              move={move}
              acknowledge={response.images.length || response.preparing ? undefined : send}
            />
          ) : (
            <p className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
              <CheckCircle2Icon className="size-4" />
              {gt`All clear. Nothing needs your attention`}
            </p>
          )}
        </div>
      </div>
      {owner &&
        !owner.archived &&
        canEdit &&
        !loading &&
        !unavailable &&
        !error &&
        (bot || reply) && (
          <BotComposer
            key={task.key}
            bot={owner}
            editorRef={editorRef}
            card={reply}
            open={lists.open.filter((c) => c.botId === owner.id)}
            draft={reply ? draft : task.draft}
            recipient={reply ? response : task}
            change={reply ? change : task.change}
            commands={commands}
            sending={sending}
            answered={!!reply && response.answered}
            send={send}
            select={select}
            detach={() => setDetached(true)}
            allowIntake={!!bot}
          />
        )}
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
