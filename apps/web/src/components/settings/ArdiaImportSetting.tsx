import { useClientSettings } from "~/hooks/useSettings";
import {
  withDeviceHubQuery,
  type DeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  sessionGrantsScope,
  AuthAccessWriteScope,
  AuthEnvironmentMaintainScope,
  AuthPreviewOperateScope,
  BrowserImportView,
  type BrowserImportAction,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useEffectEvent, useEffect, useRef, useState } from "react";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { useEnvironmentSessionState } from "~/state/session";
import { readPreviewStreamAccess } from "~/state/previewStream";
import { Button } from "../ui/button";

const decode = Schema.decodeUnknownSync(BrowserImportView);
async function request(access: DeviceHubAccess, action: BrowserImportAction) {
  return fetch(withDeviceHubQuery(access.httpBase + "/import", access), {
    credentials: access.credentials ? "include" : "omit",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(action),
    cache: "no-store",
    signal: AbortSignal.timeout(action.action === "start" ? 120000 : 20000),
  });
}

type View =
  | BrowserImportView
  | {
      state: "error";
      reason: "connection" | "session" | "permission" | "response" | "http";
      code?: number;
    };
async function importRequest(
  renew: boolean,
  action: BrowserImportAction,
  environmentId: EnvironmentId,
): Promise<View> {
  try {
    const access = await readPreviewStreamAccess(environmentId, renew);
    if (!access) return { state: "error", reason: "session" };
    let result = await request(access, action);
    if (result.status === 401) {
      const renewed = await readPreviewStreamAccess(environmentId, true);
      if (renewed) result = await request(renewed, action);
    }
    if (!result.ok)
      return {
        state: "error",
        reason: result.status === 401 ? "session" : result.status === 403 ? "permission" : "http",
        code: result.status,
      };
    try {
      return decode(await result.json());
    } catch {
      return { state: "error", reason: "response" };
    }
  } catch {
    return { state: "error", reason: "connection" };
  }
}

type Host = { environmentId: EnvironmentId };
function ImportTitle() {
  return <T>Import logins from the previous browser</T>;
}

function ImportView({ environmentId }: Host) {
  const gt = useGT();
  const [view, setView] = useState<View>({ state: "hidden" });
  const [pending, setPending] = useState(false);
  const sequence = useRef(0);
  const send = async (action: BrowserImportAction) => {
    const id = ++sequence.current;
    const passive =
      action.action === "frame" || (action.action === "status" && view.state !== "error");
    if (!passive) setPending(true);
    const next = await importRequest(view.state === "error", action, environmentId);
    if (sequence.current === id) {
      setView(next);
      setPending(false);
    }
  };
  const refresh = useEffectEvent((action: "status" | "frame") => send({ action }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the connected host's migration state when the selected host or profile changes.
  useEffect(() => {
    const initial = setTimeout(() => void refresh("status"), 250);
    return () => {
      sequence.current++;
      clearTimeout(initial);
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sample only the active native dialog and stop when it closes or the settings page unmounts.
  useEffect(() => {
    if (view.state !== "dialog" || pending) return;
    const timer = setTimeout(() => void refresh("frame"), 900);
    return () => clearTimeout(timer);
  }, [view, pending]);
  if (view.state === "hidden") return null;
  if (view.state === "error") {
    return (
      <SettingsRow
        title={<ImportTitle />}
        description={
          <span role="alert">
            {view.reason === "permission"
              ? gt`This connection lacks permission to import browser data.`
              : view.reason === "session"
                ? gt`Could not authenticate with the host. Reconnect and try again.`
                : view.reason === "response"
                  ? gt`Invalid response from the host.`
                  : view.reason === "http"
                    ? gt`Import request failed.`
                    : gt`Could not reach the host.`}
            {view.code && " (HTTP " + view.code + ")"}
          </span>
        }
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => void send({ action: "status" })}
          >
            <T>Retry</T>
          </Button>
        }
      />
    );
  }
  if (view.state === "busy")
    return (
      <SettingsRow title={<ImportTitle />} description={<T>Another session is importing.</T>} />
    );
  const description =
    "profile" in view
      ? gt`One-time import of cookies and saved passwords from the old built-in browser into Ardia profile ${{ profile: view.profile }}.`
      : undefined;
  if (view.state === "available") {
    return (
      <SettingsRow
        title={<ImportTitle />}
        description={description}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() =>
              void send({ action: "start", profileId: view.profileId, profile: view.profile })
            }
          >
            <T>Import…</T>
          </Button>
        }
      />
    );
  }
  return (
    <SettingsRow title={<ImportTitle />} description={description}>
      <div className="space-y-2 py-2 text-sm">
        {view.state === "failed" && (
          <>
            <p>
              {view.reason === "pointer" ? (
                <T>The pointer moved outside the import dialog. Refresh and try again.</T>
              ) : view.reason === "input" ? (
                <T>
                  The host could not send the click to Ardia. Check the X11 input libraries on the
                  host.
                </T>
              ) : view.reason === "frame" ? (
                <T>The host could not capture the import dialog. Refresh and try again.</T>
              ) : view.reason === "occupied" ? (
                <T>Close Chromium and make sure its profile directory is unused.</T>
              ) : (
                <T>
                  Check browser setup and the selected profile. Import needs an unused Chromium
                  profile directory.
                </T>
              )}
            </p>
            <Button disabled={pending} onClick={() => void send({ action: "status" })}>
              <T>Retry</T>
            </Button>
          </>
        )}
        {view.state === "dialog" && (
          <>
            <p>
              <T>
                Check the source, destination and selected categories. For sign-ins, choose Cookies
                and Passwords. Confirm in Ardia below.
              </T>
            </p>
            <button
              type="button"
              className="block w-full max-w-[640px] cursor-pointer"
              disabled={pending}
              onClick={(event) => {
                const img = event.currentTarget.querySelector("img");
                if (!img || !img.naturalWidth || event.detail === 0) return;
                const rect = img.getBoundingClientRect();
                void send({
                  action: "click",
                  frame: view.frame,
                  x: Math.floor(((event.clientX - rect.left) * img.naturalWidth) / rect.width),
                  y: Math.floor(((event.clientY - rect.top) * img.naturalHeight) / rect.height),
                });
              }}
            >
              <img
                className="block h-auto w-full"
                draggable={false}
                src={"data:image/png;base64," + view.image}
                alt={gt`Ardia import dialog`}
              />
            </button>
          </>
        )}
        {view.state === "verify" && (
          <>
            <p>
              <T>Open a site in this browser profile. Confirm only if you are still signed in.</T>
            </p>
            <Button disabled={pending} onClick={() => void send({ action: "verify" })}>
              <T>I verified my sign-in</T>
            </Button>
          </>
        )}
        <Button
          disabled={pending}
          variant="outline"
          onClick={() => void send({ action: "cancel" })}
        >
          <T>Cancel</T>
        </Button>
      </div>
    </SettingsRow>
  );
}
function HostImport(props: Host) {
  const { data, hasError } = useEnvironmentSessionState(props.environmentId);
  if (hasError)
    return (
      <SettingsRow
        title={<ImportTitle />}
        description={
          <span role="alert">
            <T>Could not authenticate with the host. Reconnect and try again.</T>
          </span>
        }
      />
    );
  if (!data) return null;
  if (
    ![AuthEnvironmentMaintainScope, AuthAccessWriteScope, AuthPreviewOperateScope].every((scope) =>
      sessionGrantsScope(data, scope),
    )
  )
    return (
      <SettingsRow
        title={<ImportTitle />}
        description={
          <span role="alert">
            <T>This connection lacks permission to import browser data.</T>
          </span>
        }
      />
    );
  return <ImportView key={data.sessionId} {...props} />;
}
export function ArdiaImportSetting() {
  const { environments } = useSettingsScope();
  const selected = useClientSettings((settings) => settings.browserDefaultProfileId);
  const name = useClientSettings(
    (settings) => settings.browserProfiles.find((p) => p.id === selected)?.name,
  );
  const host = environments.length === 1 ? environments[0] : undefined;
  if (!host) return null;
  return (
    <HostImport
      key={JSON.stringify([host.environmentId, selected, name])}
      environmentId={host.environmentId}
    />
  );
}
