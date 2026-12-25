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
import { canManageProviderAccount } from "@t3tools/client-runtime/provider-instance-settings";
import { isProviderSignInActive } from "@t3tools/client-runtime/provider-sign-in";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { isVendorCliInstallDriver, vendorCliBinary } from "@t3tools/shared/vendorCliInstall";
import { T, useGT, useMessages, Var } from "gt-react";
import { Fragment, type ReactNode, useRef, useState } from "react";

import { useFinishedToast } from "../../hooks/useFinishedToast";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { SettingsRow } from "./settingsLayout";
import {
  type SignInKeyChoice,
  ProviderAuthenticationSection,
  SignInStatus,
} from "./ProviderAuthenticationSection";
import { textDirection } from "~/textDirection";

interface ProviderSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly binaryPath?: string | undefined;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  // The name the user sees, such as "Antigravity" or "Claude Code".
  readonly displayName: string;
}

/** Whether the installation row applies: an install is offered, or a vendor-installed CLI is linked. */
export function showsProviderSetup(provider: ServerProvider): boolean {
  return (
    provider.setup?.canInstall === true ||
    (provider.installed && isVendorCliInstallDriver(provider.driver))
  );
}

/**
 * Install through the vendor's own installer, and sign-in, for a provider whose CLI lives on the
 * device. Rows for a `SettingsSection`.
 */
export function ProviderSetupSection(
  props: ProviderSetupSectionProps & {
    readonly signInKey?: SignInKeyChoice | undefined;
    /** Shown in place of the account while a key is used instead. */
    readonly keyRow?: ReactNode;
  },
) {
  const gt = useGT();
  const name = props.displayName;
  const canSetUp = !props.readOnly && props.provider?.setup !== undefined;
  const installPhase = useEnvironmentQuery(
    canSetUp
      ? serverEnvironment.providerInstallState({
          environmentId: props.environmentId,
          input: { instanceId: props.instanceId },
        })
      : null,
    useMessages(),
  ).data?.phase;
  if (props.readOnly) {
    return (
      <SettingsRow title={gt`Setup unavailable`} description={gt`Provider setup is read-only.`} />
    );
  }
  if (props.provider?.setup === undefined) {
    return (
      <SettingsRow
        title={gt`Update required`}
        description={gt`Update this environment to manage ${{ name }}.`}
      />
    );
  }
  return (
    <Fragment key={`${props.environmentId}:${props.instanceId}`}>
      <ProviderInstallationRow {...props} provider={props.provider} />
      {props.keyRow ??
        // Drivers without a sign-in (OpenCode, Pi, ...) have no auth state to read.
        (canManageProviderAccount(props.provider) ? (
          <ProviderAuthenticationSection
            environmentId={props.environmentId}
            environmentLabel={props.environmentLabel}
            instanceId={props.instanceId}
            provider={props.provider}
            readOnly={false}
            justInstalled={installPhase === "succeeded"}
            signInKey={props.signInKey}
          />
        ) : null)}
    </Fragment>
  );
}

type InstallAction = "install" | "cancel";

/** The CLI on the device a provider runs, and the vendor's installer while it is missing. */
function ProviderInstallationRow({
  environmentId,
  instanceId,
  provider,
  enabled,
  binaryPath,
  displayName: name,
}: ProviderSetupSectionProps & { readonly provider: ServerProvider }) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(
    canManageProviderAccount(provider) ? serverEnvironment.providerAuthState(target) : null,
    m,
  ).data;
  const installQuery = useEnvironmentQuery(serverEnvironment.providerInstallState(target), m);
  const installation = installQuery.data;
  const commandOptions = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, commandOptions);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, commandOptions);
  const [pending, setPending] = useState<InstallAction | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const active = isProviderInstallActive(installation);
  useFinishedToast(
    { running: active, succeeded: installation?.phase === "succeeded" },
    gt`Installed ${{ name }}`,
  );

  // The vendor's own command name (such as `claude`) is the default, found on PATH.
  const configuredBinary = binaryPath?.trim() ?? "";
  const customBinary =
    configuredBinary !== "" &&
    !(
      isVendorCliInstallDriver(provider.driver) &&
      configuredBinary === vendorCliBinary(provider.driver)
    );
  const installed = provider.installed || (!customBinary && installation?.installedVersion != null);
  const checking = !installed && isProviderCheckPending(provider);
  // The server offers it while the CLI is missing or only an earlier release's copy runs.
  const offered =
    installation !== null &&
    !active &&
    !checking &&
    (enabled || installed) &&
    provider.setup?.canInstall === true &&
    !customBinary;
  const linkedPath = provider.versionAdvisory?.executablePath ?? installation?.executablePath;
  const linkedVersion = provider.version ?? installation?.installedVersion;
  const failed = installation?.phase === "failed";
  const problem = error ?? installQuery.error ?? (failed ? installation.message : null);
  if (
    // The account row says when a check is still running.
    (installed ? !linkedPath : !enabled || checking) &&
    !active &&
    !offered &&
    problem === null
  ) {
    return null;
  }

  const status =
    installation?.phase === "downloading" || installation?.phase === "extracting"
      ? gt`Running the ${{ name }} installer.`
      : installation === null || installation.phase === "verifying" || checking
        ? gt`Checking ${{ name }}.`
        : installed
          ? linkedVersion
            ? gt`Installed, version ${{ version: linkedVersion }}.`
            : gt`Installed.`
          : customBinary
            ? enabled
              ? gt`The configured ${{ name }} binary is unavailable.`
              : gt`The configured ${{ name }} binary has not been checked.`
            : gt`Not installed.`;
  const installerNote = offered ? vendorInstallerNote(provider, installation) : null;
  const note =
    active || !enabled || installed
      ? null
      : customBinary
        ? gt`Check the command below.`
        : provider.setup?.canInstall !== true
          ? gt`iglo.code can't install it here. Install it yourself or set its command below.`
          : installerNote === null
            ? null
            : m(installerNote);
  const message =
    !active && !failed && installation?.message && installation.message !== status
      ? installation.message
      : null;
  const output =
    installation?.output && (active || installation.phase === "failed")
      ? installation.output
      : null;
  const command = !installed && !customBinary ? installation?.command : undefined;
  const operationId = active ? installation?.operationId : null;

  async function runCommand<A, E>(
    action: InstallAction,
    request: () => Promise<AtomCommandResult<A, E>>,
  ): Promise<void> {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    const settled = await settlePromise(request);
    pendingRef.current = false;
    setPending(null);
    if (settled._tag === "Failure") {
      setError(gt`Provider setup failed. Try again.`);
      return;
    }
    const result = settled.value;
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Provider setup failed.`,
      );
    }
  }

  return (
    <SettingsRow
      title={gt`Installation`}
      description={<SignInStatus busy={active}>{status}</SignInStatus>}
      status={
        <div className="space-y-1 empty:hidden">
          {installed && linkedPath ? (
            <p className="[overflow-wrap:anywhere]">{gt`Linked to ${{ path: linkedPath }}.`}</p>
          ) : null}
          {command ? (
            <p className="[overflow-wrap:anywhere]">
              <T>
                Install runs{" "}
                <code className="font-mono" dir="ltr">
                  <Var>{command}</Var>
                </code>
              </T>
            </p>
          ) : null}
          {note ? <p dir={textDirection(note)}>{note}</p> : null}
          {message ? <p className="[overflow-wrap:anywhere]">{message}</p> : null}
          {output ? (
            <pre
              aria-label={gt`${{ name }} installer output`}
              className="max-h-40 overflow-auto rounded-md bg-muted px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap [overflow-wrap:anywhere]"
              dir="ltr"
            >
              {output}
            </pre>
          ) : null}
          {problem ? (
            <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
              {problem}
            </p>
          ) : null}
        </div>
      }
      control={
        installQuery.error ? (
          <Button
            size="sm"
            variant="outline"
            disabled={installQuery.isPending}
            onClick={installQuery.refresh}
          >
            {installQuery.isPending ? <Spinner aria-hidden /> : null}
            <T>Retry</T>
          </Button>
        ) : operationId ? (
          <Button
            size="sm"
            variant="ghost"
            aria-label={gt`Cancel installation`}
            disabled={pending !== null}
            onClick={() =>
              void runCommand("cancel", () =>
                cancelInstall({ environmentId, input: { instanceId, operationId } }),
              )
            }
          >
            {pending === "cancel" ? <Spinner aria-hidden /> : null}
            <T>Cancel</T>
          </Button>
        ) : offered ? (
          <Button
            size="sm"
            variant={installed ? "outline" : "default"}
            disabled={pending !== null || isProviderSignInActive(auth)}
            onClick={() => void runCommand("install", () => startInstall(target))}
          >
            {pending === "install" ? <Spinner aria-hidden /> : null}
            {failed || installation.phase === "cancelled"
              ? gt`Retry installation`
              : gt`Install ${{ name }}`}
          </Button>
        ) : undefined
      }
    />
  );
}
