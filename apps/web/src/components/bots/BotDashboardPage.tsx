import type { BotCardAnswer, BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckCircle2Icon, PlusIcon, SettingsIcon } from "lucide-react";
import { useState, useRef } from "react";
import { useBots } from "../../state/bots";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Spinner } from "../ui/spinner";
import { BotConfigDialog } from "./BotConfigDialog";
import { BotCard } from "./BotCard";
import { cardsFor, changeDraft, emptyDraft, type Change, type Draft } from "./botCards.logic";
import { BotComposer } from "./BotComposer";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { Menu, MenuTrigger, MenuItem, MenuPopup } from "../ui/menu";

type DashboardProps = { botId?: string; selectedCardId?: string | undefined };
export function BotDashboardPage(props: DashboardProps) {
  const data = useBots();
  return <Dashboard key={props.botId} data={data} {...props} />;
}
export function Dashboard({
  data,
  botId,
  selectedCardId,
}: DashboardProps & { data: ReturnType<typeof useBots> }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bots, cards, commands, canEdit, error, unavailable, loading } = data;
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
  const [sending, setSending] = useState(false);
  const [detached, setDetached] = useState<string>();
  const [drafts, setDrafts] = useState(new Map<string, Draft>());
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const card =
    lists.open.find((c) => c.id === selectedCardId) ??
    lists.later.find((c) => c.id === selectedCardId) ??
    lists.dismissed.find((c) => c.id === selectedCardId) ??
    lists.open[0];
  const owner = bot ?? active.find((b) => b.id === card?.botId);
  const reply = card?.status === "open" && detached !== card.id ? card : undefined;
  const draft = drafts.get(card?.id ?? "") ?? emptyDraft;
  const change = (input: Change) => {
    if (!card) return;
    setDetached(undefined);
    setDrafts((prev) =>
      new Map(prev).set(card.id, changeDraft(prev.get(card.id) ?? emptyDraft, input)),
    );
  };
  const select = (next?: BotCardRecord, replace = false) => {
    setDetached(undefined);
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
  const move = async (status: keyof typeof lists) => {
    if (!card || sending) return;
    setSending(true);
    const result = await commands.status({ cardId: card.id, status });
    setSending(false);
    if (result) {
      if (status === "open") select(card, true);
      else advance();
    }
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
          {(["later", "dismissed"] as const).map((status) => {
            const count = lists[status].length;
            return (
              count > 0 && (
                <Menu key={status}>
                  <MenuTrigger render={<Button size="xs" variant="ghost" />}>
                    {status === "later" ? gt`Later (${{ count }})` : gt`Dismissed (${{ count }})`}
                  </MenuTrigger>
                  <MenuPopup align="end">
                    {lists[status].map((item) => (
                      <MenuItem key={item.id} disabled={sending} onClick={() => select(item)}>
                        <span className="truncate">{item.title}</span>
                      </MenuItem>
                    ))}
                  </MenuPopup>
                </Menu>
              )
            );
          })}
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
        key={card?.id}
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
            <p role="alert">{error}</p>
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
          detach={() => setDetached(card?.id)}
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
