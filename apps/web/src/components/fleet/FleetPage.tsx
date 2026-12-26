import type { HostHealthRange } from "@t3tools/contracts/hostHealth";
import { useEffect } from "react";
import { useNavigate, useSearch, useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { isElectron } from "~/env";
import { useEnvironments } from "../../state/environments";
import { SidebarInset } from "../ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { FleetMap } from "./FleetMap";
import { HostHealthDetail } from "./HostHealthDetail";
import { HOST_HEALTH_RANGES } from "./hostHealthFormat";
import { fleetReload } from "./useHostCheck";
import { useFleetHosts } from "./useHostHealth";

export interface FleetSearch {
  readonly host?: string;
  readonly range?: HostHealthRange;
}

export function FleetPage() {
  const search = useSearch({ from: "/_chat/fleet" });
  const navigate = useNavigate();
  const router = useRouter();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a document reload belongs only to the initial Fleet route
  useEffect(() => {
    const reload = fleetReload;
    if (!reload) return;
    return router.subscribe("onBeforeLoad", ({ fromLocation, toLocation }) => {
      if (fromLocation?.href !== toLocation.href) reload.close();
    });
  }, [router]);
  const gt = useGT();
  const hosts = useFleetHosts();
  const { isReady } = useEnvironments();
  const range = search.range ?? "1h";
  const selected =
    search.host === undefined
      ? null
      : (hosts.find((host) => host.environmentId === search.host) ?? null);
  const go = (next: FleetSearch) => void navigate({ to: "/fleet", search: next });

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Fleet breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current={search.host === undefined}>
              {search.host === undefined ? (
                <h1 className="truncate">
                  <T>Fleet</T>
                </h1>
              ) : (
                <button
                  type="button"
                  onClick={() => go({})}
                  className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <WorkspaceBreadcrumbText>
                    <T>Fleet</T>
                  </WorkspaceBreadcrumbText>
                </button>
              )}
            </WorkspaceBreadcrumbItem>
            {search.host === undefined ? null : (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                  <h1 className="min-w-0">
                    <WorkspaceBreadcrumbText>
                      {selected?.label ?? search.host}
                    </WorkspaceBreadcrumbText>
                  </h1>
                </WorkspaceBreadcrumbItem>
              </>
            )}
          </WorkspaceBreadcrumb>
          {selected === null ? null : (
            <ToggleGroup
              variant="segmented"
              value={[range]}
              onValueChange={(next) => {
                const picked = HOST_HEALTH_RANGES.find((option) => option === next[0]);
                if (picked !== undefined) {
                  void navigate({
                    to: "/fleet",
                    search: { host: selected.environmentId, range: picked },
                    replace: true,
                  });
                }
              }}
            >
              {HOST_HEALTH_RANGES.map((option) => (
                <Toggle key={option} value={option}>
                  {option}
                </Toggle>
              ))}
            </ToggleGroup>
          )}
        </WorkspacePageHeader>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {search.host === undefined ? (
            <FleetMap hosts={hosts} onOpen={(host) => go({ host: host.environmentId })} />
          ) : selected !== null ? (
            <HostHealthDetail host={selected} range={range} />
          ) : isReady ? (
            <p className="p-6 text-sm text-muted-foreground">
              <T>This machine is not connected or linked here anymore.</T>
            </p>
          ) : null}
        </div>
      </div>
    </SidebarInset>
  );
}
