import type { HostHealthSnapshot } from "@t3tools/contracts/hostHealth";
import { useGT } from "gt-react";
import { AlertTriangleIcon, CheckIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { hostHealthStatus } from "./hostHealthFormat";

export function HostStatusBadge({
  snapshot,
  stale,
}: {
  readonly snapshot: HostHealthSnapshot;
  readonly stale: boolean;
}) {
  const gt = useGT();
  if (stale) return <Badge variant="outline">{gt`Stale`}</Badge>;
  const status = hostHealthStatus(snapshot);
  const count = snapshot.alerts.length;
  if (status === "ok") {
    return (
      <Badge variant="success">
        <CheckIcon />
        {gt`Live metrics OK`}
      </Badge>
    );
  }
  return (
    <Badge variant={status === "critical" ? "error" : "warning"}>
      <AlertTriangleIcon />
      {status === "critical"
        ? gt({ context: "host health status with alert count" })`Critical · ${{ count }}`
        : gt({ context: "host health status with alert count" })`Warning · ${{ count }}`}
    </Badge>
  );
}
