import { withDeviceHubQuery } from "@t3tools/client-runtime/state/deviceHubAccess";
import { AuthPreviewOperateScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import { BrowserControlStatus } from "@t3tools/contracts/preview";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { useEnvironmentSessionState } from "~/state/session";
import { readPreviewStreamAccess } from "~/state/previewStream";
import { Button } from "../ui/button";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";

const decode = Schema.decodeUnknownSync(BrowserControlStatus);
async function checkControl(environmentId: EnvironmentId, signal: AbortSignal) {
  for (const renew of [false, true]) {
    const access = await readPreviewStreamAccess(environmentId, renew);
    if (!access) return;
    const response = await fetch(withDeviceHubQuery(access.httpBase + "/control", access), {
      credentials: access.credentials ? "include" : "omit",
      cache: "no-store",
      signal,
    });
    if (response.ok) return decode(await response.json()).controlOffHost;
    if (response.status !== 401) return;
  }
}
function HostControl({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { data } = useEnvironmentSessionState(environmentId);
  const allowed = !!data && sessionGrantsScope(data, AuthPreviewOperateScope);
  const [host, setHost] = useState<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const refresh = () => {
    if (!allowed) return;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    void checkControl(environmentId, AbortSignal.any([request.signal, AbortSignal.timeout(15000)]))
      .then((value) => {
        if (!request.signal.aborted && value !== undefined) setHost(value);
      })
      .catch(() => undefined);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck control after returning from the native Ardia settings.
  useEffect(() => {
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      requestRef.current?.abort();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  if (!host || !allowed) return null;
  return (
    <SettingsRow
      title={<span role="alert">{gt`Ardia control is off on ${{ host }}`}</span>}
      description={<T>Ardia → Settings → Plugins → Command Line → turn Control on</T>}
      control={
        <Button size="sm" variant="outline" onClick={refresh}>
          <T>Retry</T>
        </Button>
      }
    />
  );
}
export function ArdiaControlSetting() {
  const { environments } = useSettingsScope();
  return environments.map((host) => (
    <HostControl key={host.environmentId} environmentId={host.environmentId} />
  ));
}
