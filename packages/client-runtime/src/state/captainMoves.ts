import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerConfig } from "@t3tools/contracts/server";
import { msg, type M } from "gt-i18n";

import {
  linkBatchFailureLabel,
  type LinkMachine,
  linkWithMintedCode,
  type MintPairingCode,
} from "../linkBatch.ts";
import type { LinkableMachine } from "../linkRequest.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./runtime.ts";

/** Moves threads to a captain, or back from the one that runs them. Either can be elsewhere. */
export type CaptainMove = { readonly to: ScopedThreadRef } | { readonly from: ScopedThreadRef };

/** The machines whose captains take over threads on other machines, and whose threads can go. */
export const captainClaimEnvironments = (
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "environment">>,
): ReadonlySet<EnvironmentId> =>
  new Set(
    [...configs].flatMap(([id, config]) =>
      config.environment.capabilities.captainClaims === true ? [id] : [],
    ),
  );

/** A link the captain's machine needs before it can run threads on the other one. */
export interface CaptainLinkNeed {
  readonly captainEnvironmentId: EnvironmentId;
  readonly threadEnvironmentId: EnvironmentId;
}

const LINK_REASONS = new Set(["link_missing", "link_expired", "link_access"]);

const needsLink = (result: CaptainMoveResult): boolean => {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return false;
  const failure = squashAtomCommandFailure(result);
  return (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "CaptainLinkedThreadError" &&
    "reason" in failure &&
    LINK_REASONS.has(String(failure.reason))
  );
};

/** `Declined`: the user did not want the link, so there is nothing to report. */
export type CaptainMoveResult = AtomCommandResult<unknown, unknown> | { readonly _tag: "Declined" };

export interface CaptainMoveClient {
  /** `thread.captain.assign` on the thread's own machine. */
  readonly assign: (
    thread: ScopedThreadRef,
    move:
      | { readonly to: ScopedThreadRef["threadId"] }
      | { readonly from: ScopedThreadRef["threadId"] },
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  /** Asks the captain's machine to move a thread on another one. */
  readonly moveLinked: (
    captain: ScopedThreadRef,
    thread: ScopedThreadRef,
    move: "take" | "give_back",
  ) => Promise<AtomCommandResult<{ readonly settled: boolean }, unknown>>;
  /** Asks the user to make the link. Resolves to whether to try the move again. */
  readonly offerLink: (need: CaptainLinkNeed) => Promise<boolean>;
}

async function sendOne(
  thread: ScopedThreadRef,
  move: CaptainMove,
  client: CaptainMoveClient,
): Promise<AtomCommandResult<unknown, unknown>> {
  const captain = "to" in move ? move.to : move.from;
  if (captain.environmentId === thread.environmentId) {
    return client.assign(
      thread,
      "to" in move ? { to: captain.threadId } : { from: captain.threadId },
    );
  }
  if ("to" in move) return client.moveLinked(captain, thread, "take");
  const asked = await client.moveLinked(captain, thread, "give_back");
  if (asked._tag === "Success" ? asked.value.settled : isAtomCommandInterrupted(asked)) {
    return asked;
  }
  // The captain's machine is off, or cannot reach the thread's. This client may reach it.
  return client.assign(thread, { from: captain.threadId });
}

/**
 * Sends each thread's move, in the order given. Threads that only lack a link wait for one
 * question to the user, then go again.
 */
export async function sendCaptainMoves(
  threads: ReadonlyArray<ScopedThreadRef>,
  move: CaptainMove,
  client: CaptainMoveClient,
): Promise<ReadonlyArray<CaptainMoveResult>> {
  const results: CaptainMoveResult[] = await Promise.all(
    threads.map((thread) => sendOne(thread, move, client)),
  );
  if (!("to" in move)) return results;
  const lacking = Map.groupBy(
    threads.flatMap((thread, index) => (needsLink(results[index]!) ? [{ thread, index }] : [])),
    ({ thread }) => thread.environmentId,
  );
  for (const [threadEnvironmentId, blocked] of lacking) {
    const again = await client.offerLink({
      captainEnvironmentId: move.to.environmentId,
      threadEnvironmentId,
    });
    await Promise.all(
      blocked.map(async ({ thread, index }) => {
        results[index] = again ? await sendOne(thread, move, client) : { _tag: "Declined" };
      }),
    );
  }
  return results;
}

/** What the popup says. `source` is the captain's machine, which gets to use `target`. */
export const captainLinkOffer = (
  { source, target }: { readonly source: string; readonly target: string },
  resolve: M,
) => ({
  title: resolve(msg`Link ${{ source }} to ${{ target }}?`),
  message: resolve(
    msg`This captain runs on ${{ source }} and the thread is on ${{ target }}. To run threads there, the machines need a link with full access, which works both ways: every agent on either machine can then work on the other as you. You can remove it in Settings.`,
  ),
  confirm: resolve(msg("Link and move")),
  another: resolve(msg("Link another way")),
  cancel: resolve(msg("Cancel")),
});

/**
 * Makes that link with a code minted on the target by this client's own session. Resolves to null
 * once linked, else to why not, in words for the user.
 */
export async function linkForCaptain(
  input: {
    readonly names: Parameters<typeof captainLinkOffer>[0];
    /** Undefined when this client does not know the target. */
    readonly machine: Pick<LinkableMachine, "environmentId" | "label" | "urls"> | undefined;
    readonly mint: MintPairingCode;
    readonly link: LinkMachine;
  },
  resolve: M,
): Promise<string | null> {
  if (input.machine === undefined || input.machine.urls.length === 0) {
    return resolve(
      msg`This app has no address for ${{ target: input.names.target }} that another machine can reach.`,
    );
  }
  const outcome = await linkWithMintedCode({
    machine: input.machine,
    mint: input.mint,
    link: input.link,
  });
  return outcome.kind === "linked"
    ? null
    : (outcome.detail ?? linkBatchFailureLabel(outcome.failure, resolve));
}
