import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";

import { buildThreadRouteParams } from "../../threadRoutes";
import { useQuietThreadShell } from "../../state/entities";
import { forkRouterEnvironment, forkRouterMovesAtom, openForkRouter } from "../../state/forkRouter";
import { useEnvironmentQuery } from "../../state/query";
import { InlineButton } from "../ui/button";

/**
 * iglo.code fork: on a user message in a role-bound thread, "Move…" to another topic, or the
 * marker that it moved there (and, on the copy, where it came from). Threads without a role never
 * read moves, since the router only routes into role-bound topics.
 */
export function ForkRouterMessageActions({
  environmentId,
  threadId,
  messageId,
  text,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
}) {
  const shell = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const role = shell?.agentRole ?? null;
  if (role === null) return null;
  return (
    <RoleThreadMessageActions
      environmentId={environmentId}
      threadId={threadId}
      messageId={messageId}
      text={text}
      role={role}
    />
  );
}

function RoleThreadMessageActions({
  environmentId,
  threadId,
  messageId,
  text,
  role,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
  readonly role: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const canMove = useAtomValue(forkRouterEnvironment.move.permissionAtom(environmentId));
  const moves = useEnvironmentQuery(forkRouterMovesAtom(environmentId, threadId)).data;
  const list = moves?.type === "moves" ? moves.moves : [];
  const movedTo = list.find(
    (move) => move.sourceThreadId === threadId && move.sourceMessageId === messageId,
  );
  const movedFrom = list.find(
    (move) => move.targetThreadId === threadId && move.targetMessageId === messageId,
  );
  const linked = movedTo?.targetThreadId ?? movedFrom?.sourceThreadId ?? null;
  const linkedShell = useQuietThreadShell(
    linked === null ? null : scopeThreadRef(environmentId, linked),
  );
  const open = (target: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, target)),
    });
  const linkedTitle = linkedShell?.title ?? gt`another topic`;

  if (movedTo !== undefined) {
    return (
      <InlineButton
        tone="muted"
        onClick={() => open(movedTo.targetThreadId)}
        data-fork-router-moved
      >
        <T>
          Moved to <Var>{linkedTitle}</Var>
        </T>
      </InlineButton>
    );
  }
  return (
    <>
      {movedFrom === undefined ? null : (
        <InlineButton tone="muted" onClick={() => open(movedFrom.sourceThreadId)}>
          <T>
            Moved from <Var>{linkedTitle}</Var>
          </T>
        </InlineButton>
      )}
      {canMove && text.trim() !== "" ? (
        <InlineButton
          tone="muted"
          onClick={() =>
            openForkRouter({ environmentId, role, move: { threadId, messageId, text } })
          }
        >
          <T>Move…</T>
        </InlineButton>
      ) : null}
    </>
  );
}
