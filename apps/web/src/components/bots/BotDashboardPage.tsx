import type { AnswerInput, BotRecord, BotCardRecord } from "@t3tools/contracts/bots";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckCircle2Icon, PlusIcon, SettingsIcon } from "lucide-react";
import { useState, useReducer } from "react";
import { useBots, type BotCommands } from "../../state/bots";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { SidebarInset } from "../ui/sidebar";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Textarea } from "../ui/textarea";
import { Switch } from "../ui/switch";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { BotConfigDialog } from "./BotConfigDialog";
import { BotCard, ThreadLink } from "./BotCard";
import { BotAnswerTray } from "./BotAnswerTray";
import { cardsFor, emptyDraft } from "./botCards.logic";
import { stagedGroups, updateAnswers } from "./botAnswerTray.logic";

function Intake({ bot, commands }: { bot: BotRecord; commands: BotCommands }) {
  const gt = useGT();
  const [text, setText] = useState("");
  const [forceNewThread, setNew] = useState(false);
  const [sending, setSending] = useState(false);
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    const result = await commands.intake({ botId: bot.id, text: text.trim(), forceNewThread });
    setSending(false);
    if (!result) return;
    setText("");
    setNew(false);
    const { title } = result;
    toastManager.add({
      type: "success",
      title: result.routedTo === "new" ? gt`Started “${{ title }}”` : gt`Routed to “${{ title }}”`,
      description: <ThreadLink target={result} />,
    });
  };
  return (
    <form
      className="flex flex-wrap items-center justify-end gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="min-w-[min(100%,16rem)] flex-1">
        <Textarea
          rows={1}
          resizable={false}
          placeholder={gt`Ask or assign something to ${{ name: bot.name }}…`}
          value={text}
          disabled={sending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
      </div>
      <label className="flex items-center gap-2 text-xs">
        <Switch size="sm" checked={forceNewThread} disabled={sending} onCheckedChange={setNew} />
        {gt`New thread`}
      </label>
      <Button type="submit" size="sm" disabled={sending || !text.trim()}>
        {sending && <Spinner />}
        {gt`Send`}
      </Button>
    </form>
  );
}

export function BotDashboardPage({ botId }: { botId?: string }) {
  const data = useBots();
  return <Dashboard data={data} botId={botId} />;
}
export function Dashboard({
  data,
  botId,
}: {
  data: ReturnType<typeof useBots>;
  botId?: string | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { bots, cards, commands, canEdit, error, unavailable, loading } = data;
  const active = bots.filter((bot) => !bot.archived);
  const archived = bots.filter((bot) => bot.archived);
  const bot = bots.find((b) => b.id === botId);
  const [config, setConfig] = useState<BotRecord | null | undefined>();
  const [filter, setFilter] = useState<string | null>(null);
  const [answers, dispatch] = useReducer(updateAnswers, new Map());
  const [sending, setSending] = useState(false);
  const [drawer, setDrawer] = useState<"later" | "dismissed" | null>(null);
  const selected = botId ?? active.find((b) => b.id === filter)?.id;
  const ids = new Set(active.filter((b) => !selected || selected === b.id).map((b) => b.id));
  const open = cardsFor(cards, "open", ids);
  const groups = stagedGroups(
    cards.filter((c) => (!botId || c.botId === botId) && active.some((b) => b.id === c.botId)),
    answers,
  );
  const disabled = !canEdit || sending;
  const send = async (input: typeof AnswerInput.Type) => {
    setSending(true);
    const result = await commands.answer(input);
    if (result) dispatch({ type: "remove", id: input.cardId });
    setSending(false);
  };
  const cardView = (card: BotCardRecord) => {
    const id = card.id,
      entry = answers.get(id);
    return (
      <BotCard
        key={id}
        card={card}
        botName={bot ? undefined : active.find((b) => b.id === card.botId)?.name}
        draft={entry?.draft ?? emptyDraft}
        staged={!!entry?.staged}
        disabled={disabled}
        commands={commands}
        change={(change) => dispatch({ id, change })}
        stage={() => dispatch({ id, type: "stage" })}
        unstage={() => dispatch({ id, type: "edit" })}
        send={(answer) => void send({ cardId: id, answer })}
      />
    );
  };
  const edit = (id: string) => {
    setFilter(null);
    dispatch({ id, type: "edit" });
    requestAnimationFrame(() => {
      const card = document.getElementById("bot-card-" + id);
      card?.focus();
      card?.scrollIntoView({ block: "center" });
    });
  };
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
        {bot?.projectRepo && (
          <div className="hidden min-w-0 truncate text-xs text-muted-foreground sm:block" dir="ltr">
            {bot.projectRepo}
          </div>
        )}
        {!loading && !bot?.archived && (
          <Badge variant="secondary">{gt`${{ count: open.length }} open`}</Badge>
        )}
        <div className="ms-auto">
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
      <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
        <div className="mx-auto max-w-3xl space-y-4 px-4 py-5 text-sm">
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
          ) : (
            <>
              {bot ? (
                canEdit && <Intake key={bot.id} bot={bot} commands={commands} />
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm-pill"
                    variant={selected ? "outline" : "default"}
                    onClick={() => setFilter(null)}
                  >{gt`All Bots`}</Button>
                  {active.map((b) => (
                    <Button
                      key={b.id}
                      size="sm-pill"
                      variant={selected === b.id ? "default" : "outline"}
                      onClick={() => setFilter(b.id)}
                    >
                      {b.name} {b.openCardCount ?? 0}
                    </Button>
                  ))}
                  {selected && (
                    <Link
                      to="/bots/$botId"
                      params={{ botId: selected }}
                      className="self-center text-xs underline"
                    >{gt`Open dashboard`}</Link>
                  )}
                </div>
              )}
              {open.length ? (
                open.map(cardView)
              ) : (
                <p className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
                  <CheckCircle2Icon className="size-4" />
                  {gt`All clear. Nothing needs your attention`}
                </p>
              )}
              {(["later", "dismissed"] as const).map((status) => {
                const list = cardsFor(cards, status, ids);
                return (
                  list.length > 0 && (
                    <div key={status} className="space-y-3 border-t pt-2">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-expanded={drawer === status}
                        onClick={() => setDrawer(drawer === status ? null : status)}
                      >
                        {status === "later"
                          ? gt`Later (${{ count: list.length }})`
                          : gt`Dismissed (${{ count: list.length }})`}
                      </Button>
                      {drawer === status && list.map(cardView)}
                    </div>
                  )
                );
              })}
              {!bot && archived.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-muted-foreground">{gt`Archived`}</summary>
                  {archived.map((b) => (
                    <Button
                      key={b.id}
                      variant="ghost"
                      disabled={!canEdit}
                      onClick={() => setConfig(b)}
                    >
                      {b.name}
                    </Button>
                  ))}
                </details>
              )}
            </>
          )}
        </div>
      </div>
      <BotAnswerTray
        groups={groups}
        disabled={disabled}
        edit={edit}
        remove={(id) => dispatch({ id, type: "remove" })}
        send={(input) => void send(input)}
        batch={async (entries) => {
          setSending(true);
          const result = await commands.batch({ entries });
          if (result) dispatch({ type: "clear", ids: result.results.map((r) => r.card.id) });
          setSending(false);
        }}
      />
      {config !== undefined && (
        <BotConfigDialog
          bot={config}
          commands={commands}
          close={(saved) => {
            setConfig(undefined);
            if (saved?.archived) {
              setFilter(null);
              void navigate({ to: "/bots" });
            } else if (saved) void navigate({ to: "/bots/$botId", params: { botId: saved.id } });
          }}
        />
      )}
    </SidebarInset>
  );
}
