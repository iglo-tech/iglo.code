import { useAtomValue } from "@effect/atom-react";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotCardRecord, BotRecord } from "@t3tools/contracts/bots";
import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { Link, useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { CheckCircle2Icon, MessagesSquareIcon, PlusIcon, SettingsIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePreviewAvailable } from "../../browser/previewRuntime";
import { useRightPanelSheetLayout } from "../../hooks/useRightPanelSheetLayout";
import { useRightPanelSurfaceClose } from "../../hooks/useRightPanelSurfaceClose";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { shortcutLabelForCommand } from "../../keybindings";
import { isEditableFocused } from "../../lib/editableFocus";
import { isPreviewFocused } from "../../lib/previewFocus";
import { cn } from "../../lib/utils";
import { usePanelAnimationSettings, usePanelPresence } from "../../panelAnimations";
import {
  previewMiniPlayerSourceKey,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { useActivePreviewSessions } from "../../previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { useBots, useBotThreads } from "../../state/bots";
import {
  useDestinationThreadShells,
  useEnvironmentSupportsServerBrowser,
  useProject,
  useQuietThreadShell,
} from "../../state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import type { RightPanelTabsHandle } from "../RightPanelTabs";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { shouldRenderPreviewMiniPlayer } from "../ChatView.logic";
import { ChatCanvas } from "../chat/ChatCanvas";
import { ChatRightPanel } from "../chat/ChatRightPanel";
import { ExpandedImageDialogHost, openExpandedImagePreview } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import {
  PanelLayoutControls,
  type PanelLayoutControlsProps,
  RightPanelMaximizeControl,
  WorkspaceTitlebarControls,
} from "../chat/PanelLayoutControls";
import { RightPanelSurfaceContent } from "../chat/RightPanelSurfaceContent";
import { createChatCanvasStore } from "../chat/canvasStore";
import { useRightPanelActions } from "../chat/useRightPanelActions";
import { ThreadPreviewMiniPlayerHost } from "../preview/ThreadPreviewMiniPlayerHost";
import { useThreadPreviewCanvasSource } from "../preview/threadPreviewMiniPlayerState";
import { useEnvironmentPreviewDiscovery, usePreviewSession } from "../preview/usePreviewSession";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { BotCard } from "./BotCard";
import type { CardMove } from "./BotCardSnooze";
import { BotComposer } from "./BotComposer";
import { BotConfigDialog } from "./BotConfigDialog";
import { plainCardText } from "./botCardText";
import {
  answerFor,
  availableChoices,
  cardsFor,
  draftForCard,
  emptyDraft,
  type Change,
} from "./botCards.logic";
import { resolveBotPreviewThreadRef } from "./botPreviewThread";
import { useBotDraft } from "./useBotDraft";

const NOOP = () => {};
const EMPTY_STRING_SET = new Set<string>();
const EMPTY_STRING_MAP = new Map<string, string>();
const EMPTY_EDITORS = [] as const;
const EMPTY_PULL_REQUESTS = [] as const;

function PreviewSessionSync(props: { readonly threadRef: ScopedThreadRef }) {
  usePreviewSession(props.threadRef);
  return null;
}

function EnvironmentPreviewDiscovery(props: { readonly environmentId: EnvironmentId }) {
  useEnvironmentPreviewDiscovery(props.environmentId);
  return null;
}

function BotPreviewEnvironmentWatcher(props: { readonly environmentId: EnvironmentId }) {
  const canOperatePreview = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  const serverBrowser = useEnvironmentSupportsServerBrowser(props.environmentId);
  if (!canOperatePreview || !serverBrowser) return null;
  return <EnvironmentPreviewDiscovery environmentId={props.environmentId} />;
}

function BotThreadPreviewSync(props: { readonly threadRef: ScopedThreadRef }) {
  const canOperatePreview = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthPreviewOperateScope,
  );
  const serverBrowser = useEnvironmentSupportsServerBrowser(props.threadRef.environmentId);
  if (!canOperatePreview || !serverBrowser) return null;
  return <PreviewSessionSync threadRef={props.threadRef} />;
}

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
  const rightPanelTabsRef = useRef<RightPanelTabsHandle>(null);
  const [workspaceLayoutElement, setWorkspaceLayoutElement] = useState<HTMLDivElement | null>(null);
  const [composerElement, setComposerElement] = useState<HTMLDivElement | null>(null);
  const [chatCanvasStore] = useState(createChatCanvasStore);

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
    (!!task.draft.freeText || !!task.attachments.length || task.preparing) &&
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
        response.attachments.length > 0,
        card.selectionMode,
      );
      if (!answer) return null;
      const saved = await commands.answer({
        cardId: card.id,
        answer,
        ...(response.attachments.length ? { attachments: response.attachments } : {}),
      });
      return saved?.card.id === card.id &&
        saved.card.botId === card.botId &&
        saved.card.status === "answered"
        ? saved
        : null;
    });
    if (result && current?.isConnected) advance();
  };

  const destinationShells = useDestinationThreadShells(true);
  const visibleWorkerShells = destinationShells
    .filter(
      (shell) =>
        shell.botId !== undefined && ids.has(shell.botId) && shell.handoff?.state !== "departed",
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  const cardThreadRef = card ? scopeThreadRef(card.environmentId, card.threadId) : null;
  const workerThreadRefs: ScopedThreadRef[] = [
    ...visibleWorkerShells.map((shell) => scopeThreadRef(shell.environmentId, shell.id)),
    ...lists.open.map((item) => scopeThreadRef(item.environmentId, item.threadId)),
  ];
  const activePreviewSessions = useActivePreviewSessions();
  const rightPanelByThreadKey = useRightPanelStore((state) => state.byThreadKey);
  const miniPlayerByThreadKey = usePreviewMiniPlayerStore((state) => state.byThreadKey);
  const previewThreadRef = resolveBotPreviewThreadRef({
    cardThreadRef,
    workerThreadRefs,
    activePreviewSessions,
    rightPanelByThreadKey,
    miniPlayerByThreadKey,
  });
  const previewThreadKey = previewThreadRef ? scopedThreadKey(previewThreadRef) : null;

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const watchedEnvironmentIds = Array.from(
    new Set<EnvironmentId>([
      ...(primaryEnvironmentId ? [primaryEnvironmentId] : []),
      ...(cardThreadRef ? [cardThreadRef.environmentId] : []),
      ...(owner?.defaultEnvironmentId ? [owner.defaultEnvironmentId] : []),
      ...visibleWorkerShells.map((shell) => shell.environmentId),
    ]),
  );
  const syncedThreadRefs = Array.from(
    new Map<string, ScopedThreadRef>(
      [
        ...(previewThreadRef ? [previewThreadRef] : []),
        ...visibleWorkerShells
          .filter((shell) => threadRuntimeIsActive(shell.runtime))
          .map((shell) => scopeThreadRef(shell.environmentId, shell.id)),
      ].map((ref) => [scopedThreadKey(ref), ref]),
    ).values(),
  );

  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const settings = useClientSettings((current) => ({
    sharedPanelWidth: current.sharedPanelWidth,
  }));
  const { environments } = useEnvironments();
  const previewEnvironment = environments.find(
    (entry) => entry.environmentId === previewThreadRef?.environmentId,
  );
  const previewServerConfig = previewEnvironment?.serverConfig ?? null;
  const canOperatePreview = useEnvironmentScope(
    previewThreadRef?.environmentId ?? null,
    AuthPreviewOperateScope,
  );
  const browserAvailable = usePreviewAvailable(previewThreadRef?.environmentId ?? null);
  const previewThreadShell = useQuietThreadShell(previewThreadRef);
  const previewProject = useProject(
    previewThreadShell
      ? scopeProjectRef(previewThreadShell.environmentId, previewThreadShell.projectId)
      : null,
  );
  const previewWorkspaceRoot =
    previewThreadShell?.worktreePath ?? previewProject?.workspaceRoot ?? undefined;

  const storedRightPanelState = selectThreadRightPanelState(
    rightPanelByThreadKey,
    previewThreadRef,
  );
  const prefersRightPanelSheet = useRightPanelSheetLayout();
  const shouldUseRightPanelSheet =
    prefersRightPanelSheet && storedRightPanelState.maximized !== true;
  const activeRightPanelSurface = storedRightPanelState.isOpen
    ? (storedRightPanelState.surfaces.find(
        (surface) => surface.id === storedRightPanelState.activeSurfaceId,
      ) ?? null)
    : null;
  const rightPanelOpen = storedRightPanelState.isOpen;
  const previewPanelOpen = activeRightPanelSurface?.kind === "preview" && browserAvailable;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const rightPanelPresence = usePanelPresence(
    rightPanelOpen && previewThreadRef !== null,
    storedRightPanelState,
    panelAnimationsActive,
    previewThreadKey,
    panelAnimationDurationMs,
  );
  const rightPanelPresent = rightPanelPresence.present;
  const renderedRightPanelState = rightPanelPresence.value;
  const renderedRightPanelSurfaces = renderedRightPanelState?.surfaces ?? [];
  const renderedRightPanelSurface =
    renderedRightPanelSurfaces.find(
      (surface) => surface.id === renderedRightPanelState?.activeSurfaceId,
    ) ?? null;
  const canMaximizeRightPanel = rightPanelOpen;
  const rightPanelMaximized = canMaximizeRightPanel && storedRightPanelState.maximized === true;
  const inlineRightPanelOwnsTitleBar = rightPanelOpen && !shouldUseRightPanelSheet;

  const activePreviewMiniPlayer = previewThreadKey
    ? (miniPlayerByThreadKey[previewThreadKey] ?? null)
    : null;
  const previewMiniPlayerVisible = shouldRenderPreviewMiniPlayer(
    activePreviewMiniPlayer?.source ?? null,
    renderedRightPanelSurface,
  );
  const shownPreviewMiniPlayer =
    previewThreadRef &&
    activePreviewMiniPlayer &&
    previewMiniPlayerVisible &&
    (activePreviewMiniPlayer.source.kind === "device" || canOperatePreview)
      ? activePreviewMiniPlayer
      : null;
  const canvasPreview = useThreadPreviewCanvasSource(previewThreadRef, shownPreviewMiniPlayer);

  const {
    activateRightPanelSurfaceStable,
    closePreviewPanelStable,
    copyRightPanelFilePathStable,
    createBrowserSurface,
    createBrowserSurfaceStable,
    duplicateBrowserSurfaceStable,
    keepFileSurfaceStable,
    moveRightPanelSurfacesStable,
    openFileSurfaceStable,
    togglePreviewPanelStable,
    toggleRightPanelMaximizedStable,
    toggleRightPanelStable,
  } = useRightPanelActions({
    activeThreadRef: previewThreadRef,
    activeProject: previewProject,
    activeRightPanelSurface,
    serverSettings: previewServerConfig?.settings ?? null,
    pullRequestPanelTarget: null,
    threadPanelPresentation: "popover",
    isServerThread: previewThreadRef !== null,
    embedded: false,
    diffAvailable: false,
    browserAvailable,
    canOperatePreview,
    diffOpen: false,
    previewPanelOpen,
    rightPanelOpen,
    canMaximizeRightPanel,
    rightPanelMaximized,
    supportsPullRequests: false,
    pullRequestsSurfaceAvailable: false,
    subagentsSurfaceAvailable: false,
    gitCwd: previewWorkspaceRoot ?? null,
    activeProjectCwd: previewProject?.workspaceRoot ?? null,
    onDiffPanelOpen: undefined,
  });

  const {
    closeSurface: closeRightPanelSurface,
    closeSelectedSurfaces: closeSelectedRightPanelSurfaces,
    closeOtherSurfaces: closeOtherRightPanelSurfacesStable,
    closeSurfacesToRight: closeRightPanelSurfacesToRightStable,
    closeAllSurfaces: closeAllRightPanelSurfacesStable,
  } = useRightPanelSurfaceClose({
    threadRef: previewThreadRef,
    terminalLabelsById: EMPTY_STRING_MAP,
  });

  const onToggleRightPanel = useStableCallback(() => {
    if (!previewThreadRef) return;
    if (rightPanelOpen) {
      closePreviewPanelStable();
      return;
    }
    if (storedRightPanelState.surfaces.length > 0) {
      toggleRightPanelStable();
      return;
    }
    togglePreviewPanelStable();
  });

  const getShortcutContextStable = useStableCallback(() => ({
    terminalFocus: false,
    terminalOpen: false,
    previewFocus: isPreviewFocused(document),
    previewOpen: previewPanelOpen,
    rightPanelOpen,
    editableFocus: isEditableFocused(document.activeElement),
    modelPickerOpen: false,
    composerFocus: document.activeElement?.getAttribute("data-testid") === "composer-editor",
    draftThreadRoute: !card,
    turnRunning: false,
    composerEmpty: false,
    composerRequiresModifier: false,
    isWeb: true,
    isDesktop: false,
  }));

  const botOverlayKey = `bots:${data.draftScope ?? "local"}:${botId ?? "all"}`;
  const onExpandImage = useStableCallback((preview: ExpandedImagePreview) => {
    openExpandedImagePreview(botOverlayKey, preview);
  });
  const onFileOpen = useStableCallback((attachment: ChatFileAttachment) => {
    if (previewThreadRef) {
      useRightPanelStore.getState().openAttachment(previewThreadRef, attachment);
    }
  });

  const rightPanelShortcutLabel = shortcutLabelForCommand(keybindings, "rightPanel.toggle");
  const rightPanelMaximizeShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "rightPanel.toggleMaximized",
  );
  const rightPanelAvailable =
    previewThreadRef !== null &&
    (storedRightPanelState.surfaces.length > 0 || (canOperatePreview && browserAvailable));
  const panelToggleControlProps: PanelLayoutControlsProps = {
    showThreadPanelControl: false,
    showTerminalControl: false,
    showRightPanelControl: true,
    terminalAvailable: false,
    terminalOpen: false,
    terminalShortcutLabel: null,
    threadPanelOpen: false,
    threadPanelPresentation: "popover",
    threadPanelShortcutLabel: null,
    rightPanelAvailable,
    rightPanelOpen,
    rightPanelShortcutLabel,
    ...(canOperatePreview
      ? {}
      : {
          rightPanelUnavailableLabel: gt`Pair this client again with preview access to control browser previews.`,
        }),
    onToggleTerminal: NOOP,
    onToggleThreadPanel: NOOP,
    onToggleRightPanel,
  };

  const showComposer =
    owner && !owner.archived && canEdit && !loading && !unavailable && !error && (bot || reply);

  const rightPanelControlsAtRoot = rightPanelPresent && !shouldUseRightPanelSheet;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      {watchedEnvironmentIds.map((envId) => (
        <BotPreviewEnvironmentWatcher key={envId} environmentId={envId} />
      ))}
      {syncedThreadRefs.map((ref) => (
        <BotThreadPreviewSync key={scopedThreadKey(ref)} threadRef={ref} />
      ))}
      {rightPanelControlsAtRoot && previewThreadRef ? (
        <WorkspaceTitlebarControls
          showMaximizeControl={!shouldUseRightPanelSheet}
          rightPanelOpen={rightPanelOpen}
          animationsActive={panelAnimationsActive}
          maximized={rightPanelMaximized}
          onToggleMaximized={toggleRightPanelMaximizedStable}
          maximizeShortcutLabel={rightPanelMaximizeShortcutLabel}
        >
          <PanelLayoutControls {...panelToggleControlProps} />
        </WorkspaceTitlebarControls>
      ) : null}
      <div
        ref={setWorkspaceLayoutElement}
        className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      >
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            rightPanelMaximized && "hidden",
          )}
        >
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
            </div>
            <div className="flex shrink-0 items-center gap-1">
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
              {!rightPanelControlsAtRoot && !inlineRightPanelOwnsTitleBar && previewThreadRef ? (
                <PanelLayoutControls {...panelToggleControlProps} />
              ) : null}
            </div>
          </WorkspacePageHeader>
          <ChatCanvas
            store={chatCanvasStore}
            threadRef={previewThreadRef}
            preview={canvasPreview}
            composerOverlayElement={composerElement}
            rightPanelOpen={rightPanelOpen}
          >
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
                    draft={draft}
                    disabled={!canEdit || sending || response.answered}
                    commands={commands}
                    change={change}
                    move={move}
                    acknowledge={
                      response.attachments.length || response.preparing ? undefined : send
                    }
                  />
                ) : (
                  <p className="flex items-center justify-center gap-2 py-12 text-muted-foreground">
                    <CheckCircle2Icon className="size-4" />
                    {gt`All clear. Nothing needs your attention`}
                  </p>
                )}
              </div>
            </div>
            {showComposer && (
              <div ref={setComposerElement}>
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
                  onExpandImage={onExpandImage}
                  onFileOpen={previewThreadRef ? onFileOpen : undefined}
                />
              </div>
            )}
            {previewThreadRef && shownPreviewMiniPlayer ? (
              <ThreadPreviewMiniPlayerHost
                key={`${previewThreadKey}:${previewMiniPlayerSourceKey(shownPreviewMiniPlayer.source)}`}
                threadRef={previewThreadRef}
                miniPlayer={shownPreviewMiniPlayer}
              />
            ) : null}
          </ChatCanvas>
        </div>

        {rightPanelPresent && previewThreadRef ? (
          <ChatRightPanel
            ref={rightPanelTabsRef}
            threadRef={previewThreadRef}
            sheet={shouldUseRightPanelSheet}
            workspaceLayoutElement={workspaceLayoutElement}
            widthStorageKey={
              settings.sharedPanelWidth
                ? undefined
                : `t3code:preview-panel-width:${previewThreadKey}`
            }
            sheetAnimationDurationMs={panelAnimationsActive ? panelAnimationDurationMs : 0}
            onCloseSheet={closePreviewPanelStable}
            open={rightPanelOpen}
            keybindings={keybindings}
            getShortcutContext={getShortcutContextStable}
            maximized={rightPanelMaximized}
            layoutControls={
              rightPanelOpen ? (
                <div className="mr-px flex items-center gap-1">
                  {!shouldUseRightPanelSheet ? (
                    <RightPanelMaximizeControl
                      maximized={rightPanelMaximized}
                      onToggle={toggleRightPanelMaximizedStable}
                      shortcutLabel={rightPanelMaximizeShortcutLabel}
                    />
                  ) : null}
                  <PanelLayoutControls {...panelToggleControlProps} />
                </div>
              ) : null
            }
            surfaces={renderedRightPanelSurfaces}
            selectionScope={previewThreadKey}
            environmentId={previewThreadRef.environmentId}
            activeSurfaceId={renderedRightPanelSurface?.id ?? null}
            pendingSurfaceIds={EMPTY_STRING_SET}
            terminalLabelsById={EMPTY_STRING_MAP}
            onActivate={activateRightPanelSurfaceStable}
            onKeepFile={keepFileSurfaceStable}
            onCloseSurface={closeRightPanelSurface}
            onCloseSelectedSurfaces={closeSelectedRightPanelSurfaces}
            onCloseOtherSurfaces={closeOtherRightPanelSurfacesStable}
            onCloseSurfacesToRight={closeRightPanelSurfacesToRightStable}
            onCloseAllSurfaces={closeAllRightPanelSurfacesStable}
            onMoveSurfaces={moveRightPanelSurfacesStable}
            onCopyFilePath={copyRightPanelFilePathStable}
            onAddBrowser={() => createBrowserSurface()}
            onAddBrowserInProfile={createBrowserSurfaceStable}
            onDuplicateBrowser={duplicateBrowserSurfaceStable}
            onAddTerminal={NOOP}
            onAddDiff={NOOP}
            onAddFiles={NOOP}
            onAddPullRequest={NOOP}
            onAddPullRequests={NOOP}
            onAddDevice={NOOP}
            browserAvailable={canOperatePreview && browserAvailable}
            terminalAvailable={false}
            diffAvailable={false}
            filesAvailable={false}
            pullRequestAvailable={false}
            pullRequestsAvailable={false}
            deviceAvailable={false}
            subagentsAvailable={false}
            sideChatAvailable={false}
          >
            <RightPanelSurfaceContent
              surface={renderedRightPanelSurface}
              surfaces={renderedRightPanelSurfaces}
              activeSurfaceId={activeRightPanelSurface?.id ?? null}
              threadRef={previewThreadRef}
              serverThreadRef={previewThreadRef}
              environmentId={previewThreadRef.environmentId}
              visible={rightPanelOpen}
              composerDraftTarget={previewThreadRef}
              keybindings={keybindings}
              previewScripts={undefined}
              workspaceMutationId={null}
              workspaceRevision={null}
              getShortcutContext={getShortcutContextStable}
              onCloseSurface={closeRightPanelSurface}
              sideChatParentPanel={{
                hostRef: previewThreadRef,
                focusComposer: NOOP,
                openToolDiff: NOOP,
                runShellCommand: NOOP,
              }}
              terminal={{
                launchContext: null,
                keybindings,
                onAddTerminalContext: NOOP,
                onSplitTerminal: NOOP,
                onSplitTerminalVertical: NOOP,
                onNewTerminal: NOOP,
                onActiveTerminalChange: NOOP,
                onCloseTerminal: NOOP,
              }}
              pullRequest={{
                capabilityKnown: false,
                supported: false,
                projectId: previewProject?.id ?? null,
                pullRequests: EMPTY_PULL_REQUESTS,
                linkedPullRequest: null,
                branchPullRequest: null,
                onBack: undefined,
              }}
              issuesSupported={false}
              files={{
                projectId: previewProject?.id,
                projectName: previewProject?.title ?? null,
                workspaceRoot: previewWorkspaceRoot,
                availableEditors: EMPTY_EDITORS,
                pendingSurfaceIds: EMPTY_STRING_SET,
                onOpenFile: openFileSurfaceStable,
                onPendingChange: NOOP,
              }}
            />
          </ChatRightPanel>
        ) : null}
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
      <ExpandedImageDialogHost threadKey={botOverlayKey} />
    </SidebarInset>
  );
}
