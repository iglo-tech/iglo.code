import type { EnvironmentId, MessageId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import { createForkRouterEnvironmentAtoms } from "@t3tools/client-runtime/state/forkRouter";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";
import { readThreadShell } from "./entities";
import { readPrimaryEnvironmentId } from "./environments";

/** iglo.code fork: the global input router's environment commands and reads. */
export const forkRouterEnvironment = createForkRouterEnvironmentAtoms(connectionAtomRuntime);

export const forkRouterMovesAtom = (environmentId: EnvironmentId, threadId: ThreadId) =>
  forkRouterEnvironment.read({ environmentId, input: { type: "moves", threadId } });

export interface ForkRouterMoveSource {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly text: string;
}

export interface ForkRouterRequest {
  readonly environmentId: EnvironmentId;
  /** The role of the thread the user had open: a pick of another role always asks. */
  readonly role?: string | undefined;
  /** Set when the dialog moves a message instead of routing a new one. */
  readonly move?: ForkRouterMoveSource | undefined;
}

export const useForkRouterDialog = create<{ request: ForkRouterRequest | null }>(() => ({
  request: null,
}));

export function openForkRouter(request: ForkRouterRequest) {
  useForkRouterDialog.setState({ request });
}

export function closeForkRouter() {
  useForkRouterDialog.setState({ request: null });
}

/**
 * Opens the router for the thread the user has open, if any: its environment, and its role as
 * the one the router must not leave on its own. Otherwise the primary environment's.
 */
export function openForkRouterFor(threadRef: ScopedThreadRef | null) {
  const environmentId = threadRef?.environmentId ?? readPrimaryEnvironmentId();
  if (environmentId === null) return;
  const role = threadRef === null ? null : (readThreadShell(threadRef)?.agentRole ?? null);
  openForkRouter({ environmentId, ...(role === null ? {} : { role }) });
}
