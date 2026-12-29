import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import type { PreviewMiniPlayerState } from "../../previewMiniPlayerStore";
import type { ThreadPreviewState } from "../../previewStateStore";
import type { ThreadRightPanelState } from "../../rightPanelStore";

function hasActivePreviewSession(state: ThreadPreviewState | undefined): boolean {
  return state !== undefined && Object.keys(state.sessions).length > 0;
}

function latestPreviewUpdatedAt(state: ThreadPreviewState | undefined): string {
  if (!state) return "";
  let latest = "";
  for (const session of Object.values(state.sessions)) {
    if (session.updatedAt > latest) latest = session.updatedAt;
  }
  return latest;
}

function hasVisiblePreviewSurface(
  ref: ScopedThreadRef,
  activePreviewSessions: Readonly<Record<string, ThreadPreviewState>>,
  rightPanelByThreadKey: Readonly<Record<string, ThreadRightPanelState>>,
  miniPlayerByThreadKey: Readonly<Record<string, PreviewMiniPlayerState>>,
): boolean {
  const key = scopedThreadKey(ref);
  return (
    Boolean(rightPanelByThreadKey[key]?.isOpen) ||
    miniPlayerByThreadKey[key] !== undefined ||
    hasActivePreviewSession(activePreviewSessions[key])
  );
}

/**
 * Picks the Bot Dashboard's active preview thread: the selected card when it already shows a
 * preview, else a visible bot worker with a live preview, else the selected card or latest worker.
 */
export function resolveBotPreviewThreadRef(input: {
  readonly cardThreadRef: ScopedThreadRef | null;
  readonly workerThreadRefs: ReadonlyArray<ScopedThreadRef>;
  readonly activePreviewSessions: Readonly<Record<string, ThreadPreviewState>>;
  readonly rightPanelByThreadKey: Readonly<Record<string, ThreadRightPanelState>>;
  readonly miniPlayerByThreadKey: Readonly<Record<string, PreviewMiniPlayerState>>;
}): ScopedThreadRef | null {
  const {
    cardThreadRef,
    workerThreadRefs,
    activePreviewSessions,
    rightPanelByThreadKey,
    miniPlayerByThreadKey,
  } = input;

  if (
    cardThreadRef &&
    hasVisiblePreviewSurface(
      cardThreadRef,
      activePreviewSessions,
      rightPanelByThreadKey,
      miniPlayerByThreadKey,
    )
  ) {
    return cardThreadRef;
  }

  const seen = new Set<string>();
  const candidates: ScopedThreadRef[] = [];
  for (const ref of workerThreadRefs) {
    const key = scopedThreadKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(ref);
  }

  let best: { ref: ScopedThreadRef; rank: number; updatedAt: string } | null = null;
  for (const ref of candidates) {
    const key = scopedThreadKey(ref);
    const panelOpen = Boolean(rightPanelByThreadKey[key]?.isOpen);
    const hasMiniPlayer = miniPlayerByThreadKey[key] !== undefined;
    const previewState = activePreviewSessions[key];
    const hasSession = hasActivePreviewSession(previewState);
    if (!panelOpen && !hasMiniPlayer && !hasSession) continue;
    const rank = hasMiniPlayer ? 3 : panelOpen ? 2 : 1;
    const updatedAt = latestPreviewUpdatedAt(previewState);
    if (best === null || rank > best.rank || (rank === best.rank && updatedAt > best.updatedAt)) {
      best = { ref, rank, updatedAt };
    }
  }
  if (best) return best.ref;

  return cardThreadRef ?? candidates[0] ?? null;
}
