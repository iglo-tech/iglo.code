import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { HostCheckResult } from "@t3tools/contracts/hostHealth";
import * as Cause from "effect/Cause";
import { useState } from "react";

import { useEnvironment } from "../../state/environments";
import { peerLinkEnvironment } from "../../state/peerLinks";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { FleetHost } from "./fleetHosts";

export function useHostCheck(host: FleetHost, refresh: () => void) {
  const via = host.viaEnvironmentId;
  const environmentId = via ?? host.environmentId;
  const supported =
    useEnvironment(environmentId)?.serverConfig?.environment.capabilities.hostCheck === true;
  const allowed = useAtomValue(
    (via === null ? serverEnvironment : peerLinkEnvironment).checkHost.permissionAtom(
      environmentId,
    ),
  );
  const canReadThreads = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const direct = useAtomCommand(serverEnvironment.checkHost, { reportFailure: false });
  const linked = useAtomCommand(peerLinkEnvironment.checkHost, { reportFailure: false });
  const [result, setResult] = useState<HostCheckResult | null>(null);
  const [pending, setPending] = useState(false);
  async function check() {
    if (!allowed || !supported || pending) return;
    setPending(true);
    setResult(null);
    const response =
      via === null
        ? await direct({ environmentId, input: {} })
        : await linked({ environmentId, input: { environmentId: host.environmentId } });
    setPending(false);
    if (response._tag === "Success") {
      setResult(response.value);
      refresh();
    } else {
      const failure = Cause.squash(response.cause);
      const reason =
        typeof failure === "object" && failure !== null && "reason" in failure
          ? failure.reason
          : null;
      setResult({
        doctor: {
          state:
            reason === "incompatible"
              ? "unsupported"
              : reason === "timeout"
                ? "timeout"
                : "inaccessible",
        },
        journal:
          reason === "incompatible"
            ? "unsupported"
            : reason === "timeout"
              ? "timeout"
              : "unavailable",
      });
    }
  }
  return { allowed: allowed && supported, canReadThreads, pending, result, check };
}
