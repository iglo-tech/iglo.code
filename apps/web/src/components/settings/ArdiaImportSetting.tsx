import { useClientSettings } from "~/hooks/useSettings";
import {
  withDeviceHubQuery,
  type DeviceHubAccess,
} from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  AuthAccessWriteScope,
  AuthRelayConfigureScope,
  AuthEnvironmentMaintainScope,
  AuthPreviewOperateScope,
  BrowserImportView,
  type BrowserImportAction,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useEffectEvent, useEffect, useRef, useState } from "react";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { readPreviewStreamAccess, usePreviewStreamAccess } from "~/state/previewStream";
import { Button } from "../ui/button";

const decode = Schema.decodeUnknownSync(BrowserImportView);
async function request(access: DeviceHubAccess, action: BrowserImportAction) {
  return fetch(withDeviceHubQuery(access.httpBase + "/import", access), {
    credentials: access.credentials ? "include" : "omit",
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(action),
    cache: "no-store",
  });
}

async function importRequest(
  access: DeviceHubAccess,
  action: BrowserImportAction,
  environmentId: EnvironmentId,
): Promise<BrowserImportView> {
  try {
    let result = await request(access, action);
    if (result.status === 401) {
      const renewed = await readPreviewStreamAccess(environmentId, true);
      if (renewed) result = await request(renewed, action);
    }
    if (!result.ok) throw new Error("Import unavailable");

    return decode(await result.json());
  } catch {
    return { state: action.action === "status" ? "hidden" : "failed" };
  }
}

type Host = { environmentId: EnvironmentId; label: string };
function ImportView({ environmentId, label }: Host) {
  const gt = useGT();
  const access = usePreviewStreamAccess(environmentId, { retry: true });
  const [view, setView] = useState<BrowserImportView>({ state: "hidden" });
  const [pending, setPending] = useState(false);
  const sequence = useRef(0);
  const send = async (action: BrowserImportAction) => {
    if (!access) return;
    const id = ++sequence.current;
    const passive = action.action === "frame" || action.action === "status";
    if (!passive) setPending(true);
    const next = await importRequest(access, action, environmentId);
    if (sequence.current === id) {
      setView(next);
      setPending(false);
    }
  };
  const refresh = useEffectEvent((action: "status" | "frame") => send({ action }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the connected host's migration state when its media credentials change.
  useEffect(() => {
    if (!access) return;
    const initial = setTimeout(() => void refresh("status"), 250);
    return () => {
      sequence.current++;
      clearTimeout(initial);
    };
  }, [access]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Sample only the active native dialog and stop when it closes or the settings page unmounts.
  useEffect(() => {
    if (view.state !== "dialog" || pending) return;
    const timer = setTimeout(() => void refresh("frame"), 900);
    return () => clearTimeout(timer);
  }, [view, pending]);
  if (view.state === "hidden") return null;
  return (
    <div className="space-y-2 py-3 text-sm">
      <div className="font-medium">
        {label} · <T>Import previous browser data</T>
        {"profile" in view && <> · {view.profile}</>}
      </div>
      {view.state === "busy" ? (
        <T>Another session is importing.</T>
      ) : view.state === "available" ? (
        <Button
          disabled={pending}
          onClick={() =>
            void send({ action: "start", profileId: view.profileId, profile: view.profile })
          }
        >
          <T>Open Ardia importer</T>
        </Button>
      ) : (
        <>
          {view.state === "failed" && (
            <p>
              <T>
                Check browser setup and the selected profile. Import needs an unused Chromium
                profile directory.
              </T>
            </p>
          )}
          {view.state === "dialog" && (
            <>
              <p>
                <T>
                  Choose Chromium, check the destination and select Cookies. Confirm in Ardia below.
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
        </>
      )}
    </div>
  );
}
function HostImport(props: Host) {
  const admin = useEnvironmentScope(props.environmentId, AuthRelayConfigureScope);
  const maintain = useEnvironmentScope(props.environmentId, AuthEnvironmentMaintainScope);
  const access = useEnvironmentScope(props.environmentId, AuthAccessWriteScope);
  const preview = useEnvironmentScope(props.environmentId, AuthPreviewOperateScope);
  return admin && maintain && access && preview ? <ImportView {...props} /> : null;
}
export function ArdiaImportSetting() {
  const { environments } = useEnvironments();
  const selected = useClientSettings((settings) => settings.browserDefaultProfileId);
  const name = useClientSettings(
    (settings) => settings.browserProfiles.find((p) => p.id === selected)?.name,
  );
  return (
    <>
      {environments.map(({ environmentId, label }) => (
        <HostImport
          key={JSON.stringify([environmentId, selected, name])}
          environmentId={environmentId}
          label={label}
        />
      ))}
    </>
  );
}
