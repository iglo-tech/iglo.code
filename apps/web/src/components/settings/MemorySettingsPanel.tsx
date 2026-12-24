import { useAtomValue } from "@effect/atom-react";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isSecretReference } from "@t3tools/contracts/settingsSecretValue";
import {
  MEMORY_CLI_MINIMUM_VERSION,
  type MemoryEnvironmentStatus,
} from "@t3tools/contracts/memory";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { MemorySettings, ServerSettings } from "@t3tools/contracts/settings";
import { T, useGT, useMessages, Var } from "gt-react";
import { XIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { formatBytes } from "../../lib/formatBytes";
import { useProjects } from "../../state/entities";
import { type EnvironmentPresentation, useEnvironments } from "../../state/environments";
import { memoryEnvironment } from "../../state/memory";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { DraftInput } from "../ui/draft-input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { memorySettingsPatch } from "./memorySettings.logic";
import { SecretInput } from "./SecretInput";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useProjectMemory } from "./useProjectMemory";

type MemoryChanges = NonNullable<Parameters<typeof memorySettingsPatch>[1]>;

/** Settings → Memory: iglo.memory on the selected environment, its key, and each project's switch. */
export function MemorySettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection
          id="memory"
          title={gt({
            context: "settings section: notes agents keep about a project, not RAM",
          })`Memory`}
        >
          {null}
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <MemorySections key={environment.environmentId} environmentId={environment.environmentId} />
  );
}

function MemorySections({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  // Null until this environment has sent its config.
  const supported = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config === null ? null : config.environment.capabilities.memory === true,
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const status = useEnvironmentQuery(
    supported === true ? memoryEnvironment.status({ environmentId, input: {} }) : null,
    messages,
  );
  // Memory is environment-wide, so a project scope on this page still saves to the environment.
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const update = (changes: MemoryChanges) => {
    if (settings === null) return;
    const patch = memorySettingsPatch(settings.memory, changes);
    if (patch !== null) updateSettings(patch);
  };

  if (supported === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection
          id="memory"
          title={gt({
            context: "settings section: notes agents keep about a project, not RAM",
          })`Memory`}
        >
          <p
            className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground"
            role="status"
          >
            <Spinner className="size-3" />
            <T>Checking…</T>
          </p>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  if (!supported) {
    return (
      <SettingsPageContainer>
        <SettingsSection
          id="memory"
          title={gt({
            context: "settings section: notes agents keep about a project, not RAM",
          })`Memory`}
        >
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              This environment runs an older iglo.code without Memory. Update it to use Memory here.
            </T>
          </p>
        </SettingsSection>
        <MemoryEnvironmentsSection currentEnvironmentId={environmentId} />
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="memory"
        title={gt({
          context: "settings section: notes agents keep about a project, not RAM",
        })`Memory`}
        description={gt`Agents search the notes a project keeps in .agent/ before they ask you or guess.`}
      >
        <SettingsRow
          id="memory-enabled"
          title={gt`Use memory`}
          description={gt`Off hides the memory tools from every agent on this environment.`}
          serverScoped
          savesToEnvironment
          settingKeys={["memory"]}
          control={
            <Switch
              aria-label={gt`Use memory`}
              checked={settings?.memory.enabled ?? true}
              onCheckedChange={(checked) => update({ enabled: checked })}
            />
          }
        />
      </SettingsSection>
      {settings !== null ? (
        <MemorySetupSection
          environmentId={environmentId}
          settings={settings.memory}
          status={status.data}
          statusError={status.error}
          update={update}
        />
      ) : null}
      {settings !== null ? (
        <MemoryKeySection
          environmentId={environmentId}
          settings={settings}
          status={status.data}
          update={update}
        />
      ) : null}
      <MemoryProjectsSection environmentId={environmentId} status={status.data} />
      <MemoryEnvironmentsSection currentEnvironmentId={environmentId} />
    </SettingsPageContainer>
  );
}

/** A control this connection may not use, with the reason on hover and focus. */
function GatedControl({
  reason,
  children,
}: {
  readonly reason: string | null;
  readonly children: ReactNode;
}) {
  if (reason === null) return children;
  return (
    <SharedTooltipTrigger
      render={<span tabIndex={0} className="inline-flex rounded-md outline-none" />}
      label={reason}
    >
      <span inert className="inline-flex items-center gap-2 opacity-50">
        {children}
      </span>
    </SharedTooltipTrigger>
  );
}

function MemorySetupSection({
  environmentId,
  settings,
  status,
  statusError,
  update,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: MemorySettings;
  readonly status: MemoryEnvironmentStatus | null;
  readonly statusError: string | null;
  readonly update: (changes: MemoryChanges) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canManage = useAtomValue(memoryEnvironment.install.permissionAtom(environmentId));
  const { environment } = useSettingsScope();
  const connected = environment?.connection.phase === "connected";
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const manageReason = canManage
    ? null
    : gt`This connection lacks permission to manage tools on this environment.`;
  // The binary keys need providers:manage alone, so these rows gate themselves, not via serverScoped.
  const binarySettingReason = !connected
    ? gt`Reconnect the selected environment to change this setting.`
    : canManageProviders
      ? null
      : gt`This connection lacks permission to manage tools on this environment.`;
  const install = useAtomCommand(memoryEnvironment.install, { reportFailure: false });
  const updateBinary = useAtomCommand(memoryEnvironment.update, { reportFailure: false });
  const remove = useAtomCommand(memoryEnvironment.remove, { reportFailure: false });
  const cancel = useAtomCommand(memoryEnvironment.cancelInstall, { reportFailure: false });
  const [pending, setPending] = useState(false);
  // Only a cancelled install offers a reinstall; remove turns managed installs off on the server.
  const [stopped, setStopped] = useState(false);
  const run = async (action: typeof install) => {
    setPending(true);
    const result = await action({ environmentId, input: {} });
    setPending(false);
    setStopped(action === cancel && result._tag === "Success");
    if (result._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: gt`iglo.memory was not changed`,
        description: formatEnvironmentQueryError(result.cause, messages),
      });
    }
  };

  const installState = status?.install.state ?? null;
  const binary = status?.binary ?? null;
  const reinstallHint = settings.managedInstall && stopped && installState === "notInstalled";
  const sourceLabel =
    binary === null
      ? null
      : binary.source === "settings"
        ? gt`Custom path`
        : binary.source === "managed"
          ? gt`Installed by iglo.code`
          : binary.source === "path"
            ? gt`Found on PATH`
            : gt`Not found`;
  const progress =
    status?.install.state !== "installing"
      ? null
      : status.install.phase === "downloading"
        ? status.install.totalBytes === null
          ? gt`Downloading ${{ downloaded: formatBytes(status.install.downloadedBytes) }}`
          : gt`Downloading ${{ downloaded: formatBytes(status.install.downloadedBytes) }} of ${{ total: formatBytes(status.install.totalBytes) }}`
        : status.install.phase === "verifying"
          ? gt`Verifying the download`
          : gt`Looking up the latest release`;

  const actions =
    status === null ? null : installState === "installing" ? (
      <GatedControl reason={manageReason}>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(cancel)}>
          <T>Cancel</T>
        </Button>
      </GatedControl>
    ) : installState === "installed" ? (
      <GatedControl reason={manageReason}>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => void run(updateBinary)}
        >
          {status.install.updateAvailable && status.install.latestVersion !== null ? (
            <T>
              Update to <Var>{status.install.latestVersion}</Var>
            </T>
          ) : (
            <T>Check for updates</T>
          )}
        </Button>
        <Button
          size="sm"
          variant="ghost-destructive"
          disabled={pending}
          onClick={() => void run(remove)}
        >
          <T>Remove</T>
        </Button>
      </GatedControl>
    ) : installState === "notInstalled" ? (
      <GatedControl reason={manageReason}>
        <Button size="sm" disabled={pending} onClick={() => void run(install)}>
          <T>Install</T>
        </Button>
      </GatedControl>
    ) : null;

  return (
    <SettingsSection id="memory-install" title={gt`iglo.memory`}>
      <SettingsRow
        id="memory-binary"
        title={
          binary?.version ? (
            <T>
              iglo.memory <Var>{binary.version}</Var>
            </T>
          ) : (
            gt`iglo.memory`
          )
        }
        status={
          <span className="flex flex-col gap-0.5">
            {statusError !== null ? (
              <span className="text-destructive">{statusError}</span>
            ) : status === null ? (
              <span>
                <T>Checking…</T>
              </span>
            ) : (
              <>
                <span className="flex flex-wrap items-center gap-1.5">
                  {sourceLabel !== null ? <span>{sourceLabel}</span> : null}
                  {binary !== null && binary.path !== null ? (
                    <code className="break-all font-mono text-2xs">{binary.path}</code>
                  ) : null}
                  {binary !== null && binary.source !== "none" && !binary.compatible ? (
                    <Badge size="sm" variant="warning">
                      {binary.version === null ? <T>Unknown version</T> : <T>Too old</T>}
                    </Badge>
                  ) : null}
                </span>
                {binary !== null && binary.source !== "none" && !binary.compatible ? (
                  <span>
                    <T>
                      Memory needs iglo.memory <Var>{MEMORY_CLI_MINIMUM_VERSION}</Var> or newer.
                    </T>
                  </span>
                ) : null}
                {progress !== null ? (
                  <span className="flex items-center gap-1.5" role="status">
                    <Spinner className="size-3" />
                    {progress}
                  </span>
                ) : null}
                {status.install.state === "unsupported" ? (
                  <span>
                    {status.install.platform.unsupportedReason ??
                      gt`No iglo.memory release fits this host.`}
                  </span>
                ) : null}
                {status.install.lastError !== null ? (
                  <span className="text-destructive">{status.install.lastError}</span>
                ) : null}
                {status.lastError !== null ? (
                  <span className="text-destructive">{status.lastError.message}</span>
                ) : null}
                {reinstallHint ? (
                  <span>
                    <T>
                      iglo.code installs it again on its next start or daily check unless “Install
                      and update automatically” is off.
                    </T>
                  </span>
                ) : null}
              </>
            )}
          </span>
        }
        control={
          actions === null ? undefined : <div className="flex flex-wrap gap-2">{actions}</div>
        }
      />
      <SettingsRow
        id="memory-managed-install"
        title={gt`Install and update automatically`}
        description={gt`iglo.code keeps its own copy of iglo.memory on this environment and checks for updates daily.`}
        control={
          <GatedControl reason={binarySettingReason}>
            <Switch
              aria-label={gt`Install and update automatically`}
              checked={settings.managedInstall}
              onCheckedChange={(checked) => update({ managedInstall: checked })}
            />
          </GatedControl>
        }
      />
      <SettingsRow
        id="memory-binary-path"
        title={gt`Custom binary path`}
        description={gt`Runs this file instead. When it is missing, memory fails rather than falling back to another copy.`}
        control={
          <GatedControl reason={binarySettingReason}>
            <DraftInput
              size="sm"
              font="mono"
              className="w-full min-w-0 @min-[32rem]/settings-row:w-64"
              aria-label={gt`Custom binary path`}
              placeholder={gt`Use the managed copy or PATH`}
              autoComplete="off"
              spellCheck={false}
              value={settings.binaryPath}
              onCommit={(next) => update({ binaryPath: next.trim() })}
            />
          </GatedControl>
        }
      />
    </SettingsSection>
  );
}

function MemoryKeySection({
  environmentId,
  settings,
  status,
  update,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly status: MemoryEnvironmentStatus | null;
  readonly update: (changes: MemoryChanges) => void;
}) {
  const gt = useGT();
  const sources = useSecretSources(environmentId);
  const saved = settings.memory.openrouterApiKey;
  const reference = isSecretReference(saved) ? saved : undefined;
  const configured = reference !== undefined || (typeof saved === "string" && saved.length > 0);
  const usesCloudSpeech = settings.memory.keySource === "cloudSpeech";
  const cloudSpeechKeySet = settings.cloudSpeechCredentials.openrouter !== "";
  const keySourceLabel =
    status === null
      ? null
      : status.keySource === "own"
        ? gt`Memory's own key`
        : status.keySource === "cloudSpeech"
          ? gt`The Cloud speech key`
          : gt`None. iglo.memory reads its own credentials file.`;
  return (
    <SettingsSection
      id="memory-key"
      title={gt`OpenRouter key`}
      description={gt`Search and preparing notes call OpenRouter. Anyone who can run agents on this environment uses this key.`}
    >
      <SettingsRow
        id="memory-key-source"
        title={gt`Use Cloud speech key`}
        description={
          cloudSpeechKeySet
            ? gt`Reuses the OpenRouter key saved for dictation in Settings → Voice.`
            : gt`No OpenRouter key is saved for dictation in Settings → Voice yet.`
        }
        status={
          keySourceLabel === null ? undefined : (
            <T>
              In use: <Var>{keySourceLabel}</Var>
            </T>
          )
        }
        serverScoped
        savesToEnvironment
        settingKeys={["memory"]}
        control={
          <Switch
            aria-label={gt`Use Cloud speech key`}
            checked={usesCloudSpeech}
            onCheckedChange={(checked) => update({ keySource: checked ? "cloudSpeech" : "own" })}
          />
        }
      />
      {usesCloudSpeech ? null : (
        <SettingsRow
          id="memory-openrouter-key"
          title={gt`OpenRouter API key`}
          serverScoped
          savesToEnvironment
          settingKeys={["memory"]}
          control={
            <div className="flex w-full min-w-0 items-start gap-2 @min-[32rem]/settings-row:w-80">
              <SecretSourceInput
                aria-label={gt`OpenRouter API key`}
                size="sm"
                className="min-w-0 flex-1"
                value={reference ?? ""}
                configured={reference === undefined && configured}
                sources={sources}
                environmentId={environmentId}
                onCommit={(next) => update({ openrouterApiKey: next.trim() })}
                onSecretChange={(secret) => update({ openrouterApiKey: secret ?? "" })}
              />
              {configured ? (
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost-destructive"
                  onClick={() => update({ openrouterApiKey: "" })}
                  aria-label={gt`Clear OpenRouter API key`}
                >
                  <XIcon className="size-3.5" />
                </Button>
              ) : null}
            </div>
          }
        />
      )}
    </SettingsSection>
  );
}

function MemoryProjectsSection({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: MemoryEnvironmentStatus | null;
}) {
  const gt = useGT();
  const { scope } = useSettingsScope();
  const projects = useProjects();
  const selected =
    scope.kind === "project" || scope.kind === "checkout"
      ? new Set(scope.members.map((member) => member.id))
      : null;
  const listed = projects
    .filter(
      (project) =>
        project.environmentId === environmentId && (selected === null || selected.has(project.id)),
    )
    .toSorted((left, right) => left.title.localeCompare(right.title));
  return (
    <SettingsSection
      id="memory-projects"
      title={gt`Projects`}
      description={gt`Turning memory off for a project leaves its repository untouched.`}
    >
      {listed.length === 0 ? (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          <T>No projects on this environment.</T>
        </p>
      ) : (
        listed.map((project) => (
          <MemoryProjectRow
            key={project.id}
            environmentId={environmentId}
            projectId={project.id}
            title={project.title}
            status={status}
          />
        ))
      )}
    </SettingsSection>
  );
}

function MemoryProjectRow({
  environmentId,
  projectId,
  title,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly status: MemoryEnvironmentStatus | null;
}) {
  const gt = useGT();
  const memory = useProjectMemory(environmentId, projectId, title, status);
  const on = memory.state === "enabled" || memory.state === "off";
  const stateLabel =
    memory.state === "enabled"
      ? gt`On`
      : memory.state === "off"
        ? gt`On, but memory is off for this environment`
        : memory.state === "notInitialized"
          ? gt`Not set up. Turning it on adds .agent/ to the repository.`
          : memory.state === "disabled"
            ? gt`Off`
            : memory.state === "loading"
              ? gt`Checking…`
              : gt`Unavailable`;
  const reason = on ? memory.disableBlockedReason : memory.enableBlockedReason;
  return (
    <SettingsRow
      title={title}
      status={
        <span className="flex flex-col gap-0.5">
          <span>{stateLabel}</span>
          {memory.committedFiles !== null && memory.committedFiles.length > 0 ? (
            <span role="status">
              <T>
                Commit these files: <Var>{memory.committedFiles.join(", ")}</Var>
              </T>
            </span>
          ) : null}
        </span>
      }
      control={
        <GatedControl reason={memory.state === "loading" ? null : reason}>
          <Switch
            aria-label={gt`Memory for ${{ project: title }}`}
            checked={on}
            disabled={on ? !memory.canDisable : !memory.canEnable}
            onCheckedChange={(checked) => void (checked ? memory.enable() : memory.disable())}
          />
        </GatedControl>
      }
    />
  );
}

function MemoryEnvironmentsSection({
  currentEnvironmentId,
}: {
  readonly currentEnvironmentId: EnvironmentId;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const others = environments.filter(
    (environment) => environment.environmentId !== currentEnvironmentId,
  );
  if (others.length === 0) return null;
  return (
    <SettingsSection
      id="memory-environments"
      title={gt`Other environments`}
      description={gt`Each environment runs its own iglo.memory with its own key. A key set here goes straight from this browser to that environment.`}
    >
      {others.map((environment) => (
        <MemoryEnvironmentRow key={environment.environmentId} environment={environment} />
      ))}
    </SettingsSection>
  );
}

function MemoryEnvironmentRow({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId } = environment;
  const connected = environment.connection.phase === "connected";
  const supported = connected && environment.serverConfig?.environment.capabilities.memory === true;
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const status = useEnvironmentQuery(
    supported ? memoryEnvironment.status({ environmentId, input: {} }) : null,
    messages,
  );
  const [open, setOpen] = useState(false);
  const unavailableReason = !connected
    ? gt`This browser is not connected to this environment.`
    : !supported
      ? gt`This environment runs an older iglo.code without Memory.`
      : !canWriteSettings
        ? gt`This connection lacks permission to change settings on this environment.`
        : null;
  const data = status.data;
  const keySource =
    data === null
      ? null
      : data.keySource === "own"
        ? gt`Own key`
        : data.keySource === "cloudSpeech"
          ? gt`Cloud speech key`
          : gt`No key`;
  return (
    <SettingsRow
      title={environment.label}
      status={
        <span className="flex flex-col gap-0.5">
          {unavailableReason !== null && (!connected || !supported) ? (
            <span>{unavailableReason}</span>
          ) : status.error !== null ? (
            <span className="text-destructive">{status.error}</span>
          ) : data === null ? (
            <span>
              <T>Checking…</T>
            </span>
          ) : (
            <span className="flex flex-wrap gap-x-2">
              <span>
                {data.binary.version !== null ? (
                  <T>
                    iglo.memory <Var>{data.binary.version}</Var>
                  </T>
                ) : (
                  <T>iglo.memory not found</T>
                )}
              </span>
              {keySource !== null ? <span>{keySource}</span> : null}
              {data.enabled ? null : (
                <span>
                  <T>Memory off</T>
                </span>
              )}
            </span>
          )}
          {data?.install.lastError ? (
            <span className="text-destructive">{data.install.lastError}</span>
          ) : null}
          {data?.lastError ? (
            <span className="text-destructive">{data.lastError.message}</span>
          ) : null}
        </span>
      }
      control={
        <GatedControl reason={unavailableReason}>
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            <T>Set key</T>
          </Button>
        </GatedControl>
      }
    >
      {open ? (
        <SetMemoryKeyDialog
          environmentId={environmentId}
          label={environment.label}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </SettingsRow>
  );
}

/** Saves an OpenRouter key on another environment over this browser's own connection to it. */
function SetMemoryKeyDialog({
  environmentId,
  label,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const key = draft.trim();
    if (key === "" || busy) return;
    setBusy(true);
    setError(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { memory: { keySource: "own", openrouterApiKey: key } } },
    });
    setBusy(false);
    if (result._tag !== "Success") {
      setError(formatEnvironmentQueryError(result.cause, messages));
      return;
    }
    onClose();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            <T>
              Set the memory key on <Var>{label}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Memory on <Var>{label}</Var> will use this OpenRouter key. It is sent only to that
              environment.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="memory-key-form"
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <SecretInput
              aria-label={gt`OpenRouter API key`}
              placeholder={gt`Enter API key`}
              value={draft}
              disabled={busy}
              maxLength={4096}
              autoFocus
              onChange={(event) => setDraft(event.target.value)}
            />
            {error !== null ? <p className="text-sm text-destructive">{error}</p> : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="memory-key-form" disabled={busy || draft.trim() === ""}>
            {busy ? <Spinner /> : null}
            <T>Save key</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
