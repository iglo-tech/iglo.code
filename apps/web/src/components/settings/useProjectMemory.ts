import { useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironment } from "../../state/environments";
import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import {
  enableProjectMemory,
  projectMemoryOverridePatch,
  projectMemoryState,
} from "./memorySettings.logic";

/**
 * One project's memory switch: its state, whether this connection may flip it, and the
 * enable flow (clear the override, then set the repository up when it has no config).
 */
export function useProjectMemory(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  projectTitle: string,
) {
  const gt = useGT();
  const messages = useMessages();
  const environment = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
  const supported = connected && environment.serverConfig?.environment.capabilities.memory === true;
  const settings = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.settings ?? null,
  );
  const target =
    supported && environmentId !== null && projectId !== null
      ? { environmentId, input: { projectId } }
      : null;
  const projectStatus = useEnvironmentQuery(
    target === null ? null : memoryEnvironment.projectStatus(target),
    messages,
  );
  const status = useEnvironmentQuery(
    supported && environmentId !== null
      ? memoryEnvironment.status({ environmentId, input: {} })
      : null,
    messages,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canInit = useAtomValue(memoryEnvironment.initProject.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const initProject = useAtomCommand(memoryEnvironment.initProject, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [committedFiles, setCommittedFiles] = useState<ReadonlyArray<string> | null>(null);

  const initialized = projectStatus.data?.initialized ?? null;
  const state =
    projectId === null
      ? "unsupported"
      : projectMemoryState({ supported, settings, projectId, initialized });
  const disabledByOverride = state === "disabled";
  const needsInit = initialized === false;
  const binaryReady = status.data?.binary.compatible === true;

  const enableBlockedReason = !connected
    ? gt`Reconnect this environment to change memory for its projects.`
    : !supported
      ? gt`This environment runs an older iglo.code without Memory.`
      : disabledByOverride && !canWriteSettings
        ? gt`This connection lacks permission to change settings on this environment.`
        : needsInit && !canInit
          ? gt`This connection cannot write files in this project.`
          : needsInit && !binaryReady
            ? gt`Install iglo.memory in Settings → Memory first.`
            : null;
  const disableBlockedReason = !connected
    ? gt`Reconnect this environment to change memory for its projects.`
    : !supported
      ? gt`This environment runs an older iglo.code without Memory.`
      : !canWriteSettings
        ? gt`This connection lacks permission to change settings on this environment.`
        : null;

  const canEnable =
    !busy &&
    enableBlockedReason === null &&
    initialized !== null &&
    (state === "disabled" || state === "notInitialized");
  const canDisable =
    !busy && disableBlockedReason === null && (state === "enabled" || state === "off");

  const enable = async () => {
    if (!canEnable || environmentId === null || projectId === null || settings === null) return;
    setBusy(true);
    const result = await enableProjectMemory({
      disabledByOverride,
      initialized: initialized === true,
      writeOverride: async () => {
        const saved = await updateSettings({
          environmentId,
          input: { patch: projectMemoryOverridePatch(settings, projectId, true) },
        });
        return saved._tag === "Success"
          ? { ok: true }
          : { ok: false, message: formatEnvironmentQueryError(saved.cause, messages) };
      },
      initProject: async () => {
        const result = await initProject({ environmentId, input: { projectId } });
        return result._tag === "Success"
          ? { ok: true, files: result.value.files }
          : { ok: false, message: formatEnvironmentQueryError(result.cause, messages) };
      },
    });
    setBusy(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title:
          result.step === "init"
            ? gt`Could not set up memory for ${{ project: projectTitle }}`
            : gt`Could not turn on memory for ${{ project: projectTitle }}`,
        description: result.message,
      });
      return;
    }
    const files = result.initializedFiles;
    setCommittedFiles(files);
    toastManager.add({
      type: "success",
      title: gt`Memory is on for ${{ project: projectTitle }}`,
      ...(files !== null && files.length > 0
        ? {
            description: gt`Commit these files: ${{ files: files.join(", ") }}`,
          }
        : {}),
    });
  };

  const disable = async () => {
    if (!canDisable || environmentId === null || projectId === null || settings === null) return;
    setBusy(true);
    const saved = await updateSettings({
      environmentId,
      input: { patch: projectMemoryOverridePatch(settings, projectId, false) },
    });
    setBusy(false);
    if (saved._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`Could not turn off memory for ${{ project: projectTitle }}`,
        description: formatEnvironmentQueryError(saved.cause, messages),
      });
    }
  };

  return {
    state,
    busy,
    /** What the last set-up here left in the repository to commit. */
    committedFiles,
    canEnable,
    canDisable,
    enableBlockedReason,
    disableBlockedReason,
    enable,
    disable,
  };
}
