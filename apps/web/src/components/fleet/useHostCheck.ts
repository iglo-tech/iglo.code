import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { DOCTOR_FRESH_MS, type HostDoctorResult } from "@t3tools/contracts/hostHealth";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { useEnvironment } from "../../state/environments";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { FleetHost } from "./fleetHosts";
import { currentProblems, fleetRefresh } from "./fleetRefresh";
import { useExpired } from "./useStaleSample";

// Navigation timing describes the document load, even after the router changes the URL.
export const fleetReload = fleetRefresh(
  typeof window === "undefined"
    ? undefined
    : (window.performance.getEntriesByType?.("navigation")[0] as
        | PerformanceNavigationTiming
        | undefined),
);

export function useHostCheck(host: FleetHost, fresh: boolean, lost: boolean) {
  const gt = useGT();
  const id = host.environmentId;
  const via = host.viaEnvironmentId;
  const environmentId = via ?? id;
  const supported =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.hostCheck === true;
  const allowed = useAtomValue(
    (via === null ? serverEnvironment : peerLinkEnvironment).checkHost.permissionAtom(
      environmentId,
    ),
  );
  const direct = useAtomCommand(serverEnvironment.checkHost, { reportFailure: false });
  const linked = useAtomCommand(peerLinkEnvironment.checkHost, { reportFailure: false });
  const enabled =
    fleetReload !== null && host.availability === "live" && fresh && supported && allowed;
  const [last, setLast] = useState<{
    id: string;
    via: string | null;
    receivedAt: number;
    doctor: HostDoctorResult;
  } | null>(null);
  const read = useEffectEvent(async () => {
    const result =
      via === null
        ? await direct({ environmentId, input: {} })
        : await linked({ environmentId, input: { environmentId: id } });
    return result._tag === "Success" ? result.value.doctor : null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribe only while this route can read a fresh sample
  useEffect(() => {
    if (!enabled) {
      if (lost || !allowed || host.availability !== "live") fleetReload?.discard(id);
      return;
    }
    return fleetReload?.subscribe(id, read, (result) =>
      setLast(result ? { id, via, ...result } : null),
    );
  }, [enabled, id, via, lost, allowed, host.availability]);
  const doctor = enabled && last?.id === id && last.via === via ? last.doctor : null;
  const expired = useExpired(
    host,
    doctor && doctor.state === "ready"
      ? doctor.checkedAt
      : last
        ? toServerClock(id, last.receivedAt)
        : undefined,
    DOCTOR_FRESH_MS,
  );
  if (!doctor || expired) return null;
  switch (doctor.state) {
    case "unsupported":
      return null;
    case "stale":
      return gt`Doctor report is stale`;
    case "inaccessible":
      return gt`Doctor inaccessible`;
    case "timeout":
      return gt`Doctor timed out`;
    case "invalid":
      return gt`Invalid doctor report`;
    case "unknown-version":
      return gt`Unknown report version`;
    case "ready": {
      const problems = currentProblems(doctor);
      if (!problems.length) return null;
      const failed = problems.filter((check) => check.status === "fail");
      const warnings = problems.filter((check) => check.status === "warn");
      const labels = (items: typeof problems) =>
        items
          .map((check) =>
            check.id === "systemd.system"
              ? gt`System services`
              : check.id === "systemd.user"
                ? gt`User services`
                : check.id,
          )
          .join(", ");
      return [
        failed.length ? gt`Failed checks · ${{ checks: labels(failed) }}` : null,
        warnings.length ? gt`Check warnings · ${{ checks: labels(warnings) }}` : null,
      ]
        .filter(Boolean)
        .join(" · ");
    }
  }
}
