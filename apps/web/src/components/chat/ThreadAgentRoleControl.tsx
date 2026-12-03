import { useAtomSet, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { T, useGT } from "gt-react";
import { UserRoundIcon } from "lucide-react";

import { agentRolesListAtom, draftAgentRoleAtom, draftAgentRoleKey } from "../../state/agentRoles";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../ui/menu";
import { toastManager } from "../ui/toast";

const NO_ROLE = "";

/**
 * iglo.code fork: the thread's agent role, and the menu that binds, changes, or clears it. A draft
 * keeps its choice until its first message creates the thread with that role.
 */
export function ThreadAgentRoleControl({
  environmentId,
  threadId,
  isServerThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const shell = useThreadShell(isServerThread ? scopeThreadRef(environmentId, threadId) : null);
  const draftKey = draftAgentRoleKey(environmentId, threadId);
  const draftRole = useAtomValue(draftAgentRoleAtom(draftKey));
  const setDraftRole = useAtomSet(draftAgentRoleAtom(draftKey));
  const roles = useEnvironmentQuery(canOperate ? agentRolesListAtom(environmentId) : null).data;
  const updateMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const role = isServerThread ? (shell?.agentRole ?? null) : draftRole;
  const available = roles?.roles ?? [];
  if (role === null && available.length === 0) return null;

  const choose = (value: string) => {
    const next = value === NO_ROLE ? null : value;
    if (next === role) return;
    if (!isServerThread) {
      setDraftRole(next);
      return;
    }
    void updateMetadata({ environmentId, input: { threadId, agentRole: next } }).then((result) => {
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Couldn't change the thread's role`,
          description: error instanceof Error ? error.message : gt`An error occurred.`,
        });
      }
    });
  };

  const label = role ?? gt`Role`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        disabled={!canOperate}
        render={<Button size="xs" variant={role === null ? "ghost" : "secondary"} />}
        className="max-w-32 min-w-0 shrink-0"
        aria-label={
          role === null ? gt`Choose a role for this thread` : gt`Role: ${{ role }}. Change role`
        }
      >
        <UserRoundIcon aria-hidden />
        <span className="truncate">{label}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuGroup>
          <DropdownMenuLabel>
            <span className="block max-w-72 whitespace-normal">
              <T>A new role starts the thread's next turn with a fresh context.</T>
            </span>
          </DropdownMenuLabel>
        </DropdownMenuGroup>
        <DropdownMenuRadioGroup value={role ?? NO_ROLE} onValueChange={choose}>
          <DropdownMenuRadioItem value={NO_ROLE} closeOnClick>
            <span>
              <T>No role</T>
            </span>
          </DropdownMenuRadioItem>
          {available.map((entry) => (
            <DropdownMenuRadioItem key={entry.name} value={entry.name} closeOnClick>
              <span className="flex min-w-0 max-w-72 flex-col">
                <span className="truncate font-medium">{entry.name}</span>
                <span className="whitespace-normal text-muted-foreground text-xs">
                  {entry.description}
                </span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
