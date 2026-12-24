import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";

const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

const idleRefreshAtom: Atom.Atom<ProviderWorkspaceSnapshotRefreshState | undefined> = Atom.make<
  ProviderWorkspaceSnapshotRefreshState | undefined
>(undefined).pipe(Atom.withLabel("provider-workspace-snapshot-refresh:idle"));

/**
 * Keeps the selected provider's workspace snapshot fresh for the composer's
 * cwd. Each new draft target or skill/slash picker opening asks for a scan
 * newer than the snapshot it started with. Returns a check to run when the
 * user types, and whether the cwd's skills are still being scanned.
 */
export function useProviderWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId | undefined;
  /** Omitted by the model picker, which only needs the TTL-fresh catalog. */
  readonly composerDraftTargetKey?: string;
  readonly workspacePickerOpen?: boolean;
}): { readonly refresh: () => void; readonly scanning: boolean } {
  const { environmentId, gitCwd, instanceId, composerDraftTargetKey } = input;
  const workspacePickerOpen = input.workspacePickerOpen ?? false;
  const [pickerOpenCount, setPickerOpenCount] = useState(0);
  const [wasPickerOpen, setWasPickerOpen] = useState(workspacePickerOpen);
  if (wasPickerOpen !== workspacePickerOpen) {
    setWasPickerOpen(workspacePickerOpen);
    if (workspacePickerOpen) setPickerOpenCount((count) => count + 1);
  }
  const atom =
    environmentId && gitCwd && instanceId
      ? providerWorkspaceSnapshotRefresh({
          environmentId,
          instanceId,
          cwd: gitCwd,
          ...(composerDraftTargetKey === undefined
            ? {}
            : { revalidation: `${composerDraftTargetKey}:${pickerOpenCount}` }),
        })
      : idleRefreshAtom;
  return {
    refresh: useAtomRefresh(atom),
    scanning: isProviderWorkspaceSnapshotScanning(useAtomValue(atom)),
  };
}
