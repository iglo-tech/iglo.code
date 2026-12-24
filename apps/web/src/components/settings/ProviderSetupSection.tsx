import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  isProviderInstallActive,
  vendorInstallerNote,
} from "@t3tools/client-runtime/provider-install";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ANTIGRAVITY_AUTH_METHODS, type AntigravityAuthMethod } from "@t3tools/contracts/settings";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";
import { isVendorCliInstallDriver, vendorCliBinary } from "@t3tools/shared/vendorCliInstall";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";
import { textDirection } from "~/textDirection";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly authMethod?: AntigravityAuthMethod | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly onEnable: () => void;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
}

export function readAntigravityAuthMethod(config: unknown): AntigravityAuthMethod {
  const value =
    config !== null && typeof config === "object" && "authMethod" in config
      ? config.authMethod
      : undefined;
  return (
    ANTIGRAVITY_AUTH_METHODS.find((method) => method.value === value)?.value ?? "oauth-personal"
  );
}

/** Whether the runtime row applies: an install is offered, or a vendor-installed CLI is linked. */
export function showsProviderSetup(provider: ServerProvider): boolean {
  return (
    provider.setup?.canInstall === true ||
    (provider.installed && isVendorCliInstallDriver(provider.driver))
  );
}

/** Runs the vendor's own installer on the device, then links to the CLI it put there. */
export function ProviderSetupSection(props: ProviderSetupSectionProps) {
  const gt = useGT();
  const name = props.displayName;
  return (
    <section
      aria-label={gt`${{ name }} setup`}
      className="@container/setup divide-y divide-border/50 text-xs [&_[data-slot=settings-row]]:rounded-none"
    >
      <SettingsRow
        className="@max-lg/setup:[&>div:first-child]:flex @max-lg/setup:[&>div:first-child]:items-stretch @max-lg/setup:[&>div:first-child]:gap-3"
        title={gt`Environment`}
        description={gt`Device that runs this provider.`}
        control={
          <div className="flex min-w-0 flex-col gap-2 sm:items-end">
            <span
              className="text-muted-foreground [overflow-wrap:anywhere]"
              dir={textDirection(props.environmentLabel)}
            >
              {props.environmentLabel}
            </span>
            {!props.enabled && !props.readOnly ? (
              <Button size="sm" variant="outline" onClick={props.onEnable}>
                {gt`Enable ${{ name }}`}
              </Button>
            ) : null}
          </div>
        }
      />
      {props.readOnly ? (
        <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
      ) : props.provider?.setup === undefined ? (
        <SettingsRow
          title={gt`Update required`}
          description={gt`Update this environment to manage ${{ name }}.`}
        />
      ) : (
        <ProviderSetupActions
          key={`${props.environmentId}:${props.instanceId}`}
          environmentId={props.environmentId}
          environmentLabel={props.environmentLabel}
          instanceId={props.instanceId}
          provider={props.provider}
          binaryPath={props.binaryPath}
          authMethod={props.authMethod ?? "oauth-personal"}
          enabled={props.enabled}
          name={name}
        />
      )}
    </section>
  );
}

function ProviderSetupActions({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  enabled,
  binaryPath,
  name,
}: Pick<
  ProviderSetupSectionProps,
  "environmentId" | "environmentLabel" | "instanceId" | "enabled" | "binaryPath"
> & {
  readonly provider: ServerProvider;
  readonly authMethod: AntigravityAuthMethod;
  readonly name: string;
}) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  // Drivers without a sign-in (OpenCode, Pi, ...) have no auth state to read.
  const canAuthenticate = provider.setup?.canAuthenticate === true;
  const authQuery = useEnvironmentQuery(
    canAuthenticate ? serverEnvironment.providerAuthState(target) : null,
    useMessages(),
  );
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    useMessages(),
  );
  const auth = authQuery.data;
  const installation = installQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const [pendingLabel, setPendingLabel] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const authActive =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const installActive = isProviderInstallActive(installation);
  // The vendor's own command name (such as `claude`) is the default, found on PATH.
  const configuredBinary = binaryPath?.trim() ?? "";
  const usesCustomBinary =
    configuredBinary !== "" &&
    !(
      isVendorCliInstallDriver(provider.driver) &&
      configuredBinary === vendorCliBinary(provider.driver)
    );
  const installed =
    provider.installed || (!usesCustomBinary && installation?.installedVersion != null);
  const checking = !installed && isProviderCheckPending(provider);
  const installerNote =
    !installActive && !checking && provider.setup?.canInstall && !usesCustomBinary
      ? vendorInstallerNote(provider, installation)
      : null;
  const queryError = authQuery.error ?? installQuery.error;
  const actionsDisabled = pendingLabel !== null || queryError !== null;
  const linkedPath = provider.versionAdvisory?.executablePath ?? installation?.executablePath;
  const linkedVersion = provider.version ?? installation?.installedVersion;
  const installationStatusMessage =
    installation === null
      ? gt`Checking ${{ name }}.`
      : installation?.phase === "downloading" || installation?.phase === "extracting"
        ? gt`Running the ${{ name }} installer.`
        : installation?.phase === "verifying"
          ? gt`Checking ${{ name }}.`
          : checking
            ? gt`Checking ${{ name }}.`
            : installed
              ? linkedVersion
                ? gt`Installed, version ${{ version: linkedVersion }}.`
                : gt`Installed.`
              : usesCustomBinary
                ? enabled
                  ? gt`The configured ${{ name }} binary is unavailable.`
                  : gt`The configured ${{ name }} binary has not been checked.`
                : gt`Not installed.`;
  const installOutput =
    installation?.output && (installActive || installation.phase === "failed")
      ? installation.output
      : null;

  async function runCommand<A, E>(
    label: string,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<boolean> {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPendingLabel(label);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPendingLabel(null);
    if (settled._tag === "Failure") {
      setError(gt`Provider setup failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider setup failed.`,
        );
      }
      return false;
    }
    return true;
  }

  return (
    <div className="divide-y divide-border/50">
      {/* Keep the live region first so sibling divider rules do not add a divider after the last visible
       * row. */}
      <p className="sr-only" role="status">
        {pendingLabel ? `${pendingLabel}.` : null}
      </p>
      <SettingsRow
        title={gt`Runtime`}
        className="@max-lg/setup:[&>div:first-child]:flex @max-lg/setup:[&>div:first-child]:items-stretch @max-lg/setup:[&>div:first-child]:gap-3"
        description={gt`Runs the ${{ name }} CLI installed on this device. Install and update it with the vendor's own installer.`}
        status={
          <div className="space-y-2">
            {installed && linkedPath ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                {gt`Linked to ${{ path: linkedPath }}.`}
              </p>
            ) : null}
            {!installed && installation?.command && !usesCustomBinary ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                <T>
                  Install runs{" "}
                  <code className="font-mono" dir="ltr">
                    <Var>{installation.command}</Var>
                  </code>
                </T>
              </p>
            ) : null}
            {installerNote === null ? null : (
              <p dir={textDirection(m(installerNote))} className="text-muted-foreground">
                {m(installerNote)}
              </p>
            )}
            {usesCustomBinary ? (
              <p className="text-muted-foreground">
                <T>Uses the custom binary path below. Install and update it there yourself.</T>
              </p>
            ) : null}
            {!installed && !provider.setup?.canInstall && !usesCustomBinary ? (
              <p className="text-muted-foreground">
                <T>
                  No official installer for this device. Install it yourself, then recheck, or set a
                  binary path.
                </T>
              </p>
            ) : null}
          </div>
        }
        control={
          <div className="flex w-full min-w-0 flex-col gap-2 @min-[32rem]/settings-row:w-56 @min-[32rem]/settings-row:text-right">
            <p role="status" className="min-h-4 text-muted-foreground tabular-nums">
              {installationStatusMessage}
            </p>
            {!installActive &&
            installation?.message &&
            installation.message !== installationStatusMessage ? (
              <p className="text-muted-foreground [overflow-wrap:anywhere]">
                {installation.message}
              </p>
            ) : null}
            {installOutput ? (
              <pre
                aria-label={gt`${{ name }} installer output`}
                className="max-h-40 overflow-auto rounded-md bg-muted px-2 py-1.5 text-left font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere]"
                dir="ltr"
              >
                {installOutput}
              </pre>
            ) : null}
            <div className="grid min-h-7">
              <div className="grid">
                {installActive && installation?.operationId ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled}
                    onClick={() => {
                      const operationId = installation?.operationId;
                      if (!operationId) return;
                      void runCommand(gt`Cancelling installation`, () =>
                        cancelInstall({ environmentId, input: { instanceId, operationId } }),
                      );
                    }}
                  >
                    <T>Cancel installation</T>
                  </Button>
                ) : !installActive &&
                  !checking &&
                  // The server offers it while the CLI is missing or only an earlier release's copy runs.
                  provider.setup?.canInstall &&
                  !usesCustomBinary ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={actionsDisabled || authActive}
                    onClick={() =>
                      void runCommand(gt`Starting installation`, () => startInstall(target))
                    }
                  >
                    {installation?.phase === "failed" || installation?.phase === "cancelled"
                      ? gt`Retry installation`
                      : gt`Install ${{ name }}`}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        }
      />

      {canAuthenticate ? (
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          instanceId={instanceId}
          provider={provider}
          readOnly={false}
        />
      ) : null}

      {error || queryError ? (
        <div className="grid gap-2 px-3 py-3 sm:px-4">
          <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
            {error ?? queryError}
          </p>
          {queryError ? (
            <Button
              size="sm"
              variant="outline"
              className="w-fit"
              onClick={() => {
                authQuery.refresh();
                installQuery.refresh();
              }}
            >
              <T>Retry setup status</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
