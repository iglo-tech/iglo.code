import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import {
  linkBatchBlockLabel,
  linkBatchCandidates,
  linkBatchFailureLabel,
  type LinkBatchOutcome,
  linkBatchSummary,
  linkListState,
  runLinkBatch,
} from "@t3tools/client-runtime/link-batch";
import { connectionStatusText } from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Result from "effect/Result";
import { PlusIcon } from "lucide-react";
import { T, useGT, useMessages, plural, part, n } from "gt-react";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useContext, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { connectPairing as connectPairingAtom } from "~/connection/onboarding";
import { useEnvironment, useEnvironments } from "~/state/environments";
import { mintPairingCodeOn } from "~/state/peerPairingCode";
import { peerLinkEnvironment, useLinkableMachines } from "~/state/peerLinks";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { parsePairingUrlFields } from "./ConnectionsSettings.logic";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const NO_MACHINES: ReadonlySet<EnvironmentId> = new Set();
const NO_OUTCOMES: ReadonlyMap<EnvironmentId, LinkBatchOutcome> = new Map();

/** The one way to connect machines: this one and the ones the user picks or pastes a link to. */
export function ConnectMachinesAction({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const [open, setOpen] = useState(false);
  const canLink = useAtomValue(peerLinkEnvironment.link.permissionAtom(environmentId));
  const offers = offersLinkedEnvironments(useEnvironment(environmentId)?.serverConfig);
  if (!canLink || !offers) return null;
  return (
    <>
      <Button size="xs" variant="default" onClick={() => setOpen(true)}>
        <PlusIcon className="size-3" />
        <T>Connect</T>
      </Button>
      <ConnectMachinesDialog environmentId={environmentId} open={open} onOpenChange={setOpen} />
    </>
  );
}

/**
 * Links `environmentId` both ways with the machines the user picks. A machine this app
 * does not reach yet joins it first from a pasted Pair device link. Each link's pairing code
 * is minted on its machine and passed straight to the linking environment; none is ever held
 * in state, shown, or logged. Devices follow links, so every browser then reaches them too.
 */
export function ConnectMachinesDialog({
  environmentId,
  open,
  onOpenChange,
  onLinked,
  preset,
  presetOnly = false,
  expectedEnvironmentId,
}: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Runs once a batch linked every machine it was given. */
  readonly onLinked?: () => void;
  /** Machines picked before the dialog opened. Those a batch cannot link stay unticked. */
  readonly preset?: ReadonlyArray<EnvironmentId>;
  /** Lists only the `preset` machines: they were picked for this link, not as a suggestion. */
  readonly presetOnly?: boolean;
  /** The machine the dialog was opened to connect: a pasted link must be from it, and a link it already has can be replaced. */
  readonly expectedEnvironmentId?: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const sourceLabel = useEnvironments().environments.find(
    (environment) => environment.environmentId === environmentId,
  )?.label;
  const known = useLinkableMachines(environmentId, open);
  // Machines joined here from a pasted link: listed even when the dialog lists only `preset`.
  const [joined, setJoined] = useState(NO_MACHINES);
  // Joined machines still to link, once their connection is up and they can be linked.
  const [awaiting, setAwaiting] = useState(NO_MACHINES);
  const machines =
    presetOnly && preset !== undefined
      ? known.filter(
          (machine) => preset.includes(machine.environmentId) || joined.has(machine.environmentId),
        )
      : known;
  // The same shared list `useLinkableMachines` reads `linked` from.
  const links = useEnvironmentQuery(
    open ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  const linksState = linkListState(links);
  const registry = useContext(RegistryContext);
  const writable = useEnvironmentsWithScope(machines, AuthAccessWriteScope);
  const [selected, setSelected] = useState<ReadonlySet<EnvironmentId>>(() => new Set(preset));
  const [outcomes, setOutcomes] = useState(NO_OUTCOMES);
  const [linking, setLinking] = useState(NO_MACHINES);
  const [pairingLink, setPairingLink] = useState("");
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairing, setPairing] = useState(false);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  // Enter then a click can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  // The failure cause holds the request, and with it the code; keep it out of the console.
  const quiet = { reportFailure: false, reportDefect: false };
  const link = useAtomCommand(peerLinkEnvironment.linkInBatch, {
    label: "connect machines",
    ...quiet,
  });
  const candidates = linkBatchCandidates(machines, writable, linksState, expectedEnvironmentId);
  const selectable = candidates.flatMap(({ machine, blocked }) =>
    blocked === null && outcomes.get(machine.environmentId)?.kind !== "linked" ? [machine] : [],
  );
  const chosen = selectable.filter((machine) => selected.has(machine.environmentId));
  const busy = linking.size > 0 || pairing;
  const readyToLink = selectable.filter((machine) => awaiting.has(machine.environmentId));
  // A joined machine whose connection failed for good is not waited for.
  const failedToConnect = new Map(
    machines.flatMap((machine) =>
      awaiting.has(machine.environmentId) &&
      (machine.saved?.connection.phase === "error" ||
        machine.saved?.connection.phase === "unsupported")
        ? [[machine.environmentId, machine.saved.connection] as const]
        : [],
    ),
  );
  const waiting = [...awaiting].some(
    (id) => !failedToConnect.has(id) && !readyToLink.some((m) => m.environmentId === id),
  );
  const pasted = pairingLink.trim() !== "";
  const summary = linkBatchSummary(outcomes);
  const oneWay = [...outcomes.values()].filter(
    (outcome) =>
      outcome.kind === "linked" &&
      (outcome.reciprocal?.kind === "failed" || outcome.reciprocal?.kind === "unsupported"),
  ).length;

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setSelected(NO_MACHINES);
      setOutcomes(NO_OUTCOMES);
      setPairingLink("");
      setPairingError(null);
      setJoined(NO_MACHINES);
      setAwaiting(NO_MACHINES);
    }
  };
  const toggle = (id: EnvironmentId, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const addTo = (current: ReadonlySet<EnvironmentId>, id: EnvironmentId) =>
    new Set(current).add(id);
  /**
   * Joins the machine a pasted Pair device link names. It is linked once this app's session
   * there is connected and it passes the same checks as any listed machine.
   */
  const joinPasted = async () => {
    const fields = parsePairingUrlFields(pairingLink);
    if (fields === null) {
      setPairingError(gt`Paste the whole link from Pair device on the other machine.`);
      return;
    }
    setPairing(true);
    setPairingError(null);
    const result = await connectPairing({
      ...fields,
      refusedEnvironmentId: environmentId,
      ...(expectedEnvironmentId === undefined ? {} : { expectedEnvironmentId }),
    });
    setPairing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setPairingError(
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Could not connect with that link.`,
        );
      }
      return;
    }
    setPairingLink("");
    const id = result.value;
    setJoined((current) => addTo(current, id));
    setAwaiting((current) => addTo(current, id));
    setSelected((current) => addTo(current, id));
  };
  const linkMachines = async (machinesToLink: ReadonlyArray<(typeof selectable)[number]>) => {
    if (inFlight.current || machinesToLink.length === 0) return;
    inFlight.current = true;
    setLinking(new Set(machinesToLink.map((machine) => machine.environmentId)));
    const results = await runLinkBatch({
      machines: machinesToLink,
      mint: mintPairingCodeOn,
      link: async (input) => {
        const result = await link({ environmentId, input });
        return result._tag === "Success"
          ? Result.succeed(result.value)
          : Result.fail(squashAtomCommandFailure(result));
      },
      // Devices follow link names, on this machine and each linked one.
      refreshLinks: () => {
        links.refresh();
        for (const id of [
          environmentId,
          ...machinesToLink.map((machine) => machine.environmentId),
        ]) {
          registry.refresh(peerLinkEnvironment.names({ environmentId: id, input: {} }));
          // Each link went both ways, so the peer's own list changed too.
          if (id !== environmentId) {
            registry.refresh(peerLinkEnvironment.list({ environmentId: id, input: {} }));
          }
        }
      },
      onOutcome: (id, outcome) => {
        setOutcomes((current) => new Map(current).set(id, outcome));
        setLinking((current) => {
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      },
    });
    inFlight.current = false;
    setLinking(NO_MACHINES);
    // What failed stays picked, so linking again retries only those.
    const failed = new Set(linkBatchSummary(results).failed);
    setSelected((current) => {
      const next = new Set(current);
      for (const machine of machinesToLink) {
        if (!failed.has(machine.environmentId)) next.delete(machine.environmentId);
      }
      return next;
    });
    if (failed.size === 0) onLinked?.();
  };
  const submit = async () => {
    if (inFlight.current || (chosen.length === 0 && !pasted)) return;
    if (pasted) await joinPasted();
    await linkMachines(chosen.filter((machine) => !awaiting.has(machine.environmentId)));
  };
  const linkReady = useEffectEvent(() => {
    if (inFlight.current || readyToLink.length === 0) return;
    setAwaiting((current) => {
      const next = new Set(current);
      for (const machine of readyToLink) next.delete(machine.environmentId);
      return next;
    });
    void linkMachines(readyToLink);
  });
  const readyKey = readyToLink.map((machine) => machine.environmentId).join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a joined machine is linked once its connection, an external system, comes up
  useEffect(() => {
    if (readyKey !== "" && !busy) linkReady();
  }, [readyKey, busy]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        handleOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {sourceLabel === undefined
              ? gt`Connect machines`
              : gt`Connect machines with ${{ source: sourceLabel }}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Each machine you connect is linked both ways with full access, and every browser that
              reaches one of them reaches the others too. Each link appears under Clients in that
              machine's Sharing & access, where it can be revoked.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            {candidates.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {presetOnly ? (
                  <T>This app does not reach that machine yet. Paste a link from it below.</T>
                ) : (
                  <T>This app knows no other machines yet. Paste a link from one below.</T>
                )}
              </p>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">
                    <T>Machines</T>
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost-muted"
                    disabled={busy || selectable.length === 0}
                    onClick={() =>
                      setSelected(
                        chosen.length === selectable.length
                          ? NO_MACHINES
                          : new Set(selectable.map((machine) => machine.environmentId)),
                      )
                    }
                  >
                    {chosen.length === selectable.length && selectable.length > 0
                      ? gt`Select none`
                      : gt`Select all`}
                  </Button>
                </div>
                {linksState === "loaded" ? null : (
                  <div
                    role="status"
                    className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                  >
                    {linksState === "loading" ? (
                      <T>Checking which machines are already linked…</T>
                    ) : (
                      <>
                        <span className="text-destructive">
                          {gt`Could not check which machines are already linked, so none can be picked: ${{ error: links.error ?? "" }}`}
                        </span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={links.isPending}
                          onClick={links.refresh}
                        >
                          <T>Retry</T>
                        </Button>
                      </>
                    )}
                  </div>
                )}
                <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
                  {candidates.map(({ machine, blocked }) => {
                    const id = machine.environmentId;
                    const outcome = outcomes.get(id);
                    const available = blocked === null && outcome?.kind !== "linked";
                    const reciprocal = outcome?.kind === "linked" ? outcome.reciprocal : undefined;
                    const lost = failedToConnect.get(id);
                    const status =
                      lost !== undefined
                        ? connectionStatusText(lost, m)
                        : linking.has(id) || (awaiting.has(id) && blocked === "not_connected")
                          ? gt`Connecting…`
                          : outcome?.kind === "linked"
                            ? reciprocal?.kind === "linked"
                              ? gt({
                                  context:
                                    "status of a machine that was just linked in both directions",
                                })`Linked both ways`
                              : reciprocal?.kind === "failed" || reciprocal?.kind === "unsupported"
                                ? gt({
                                    context:
                                      "status of a machine: the link to it was made, the link back from it failed",
                                  })`Linked one way`
                                : gt({
                                    context: "status of a machine that was just linked",
                                  })`Linked`
                            : outcome?.kind === "failed"
                              ? linkBatchFailureLabel(outcome.failure, m)
                              : blocked === null
                                ? null
                                : linkBatchBlockLabel(blocked, m);
                    return (
                      <li key={id}>
                        <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 text-sm has-data-disabled:cursor-default">
                          <Checkbox
                            checked={available && selected.has(id)}
                            disabled={busy || !available}
                            onCheckedChange={(checked) => toggle(id, checked)}
                          />
                          <EnvironmentMachineIcon
                            kind={machine.machine}
                            className="size-4 shrink-0 text-muted-foreground"
                          />
                          <span className="min-w-0 flex-1">
                            <span dir="auto" className="block truncate font-medium">
                              {machine.label}
                            </span>
                            {outcome?.kind === "failed" && outcome.detail !== null ? (
                              <span className="block text-xs text-destructive">
                                {outcome.detail}
                              </span>
                            ) : null}
                            {reciprocal?.kind === "failed" ? (
                              <span className="block text-xs text-destructive">
                                {gt`Could not link back: ${{ reason: reciprocal.message }}`}
                              </span>
                            ) : reciprocal?.kind === "unsupported" ? (
                              <span className="block text-xs text-muted-foreground">
                                {gt`It runs an iglo.code version that does not link back. Update it there, then link again.`}
                              </span>
                            ) : null}
                          </span>
                          {status === null ? null : (
                            <span
                              className={
                                lost !== undefined ||
                                outcome?.kind === "failed" ||
                                reciprocal?.kind === "failed"
                                  ? "shrink-0 text-xs text-destructive"
                                  : "shrink-0 text-xs text-muted-foreground"
                              }
                            >
                              {status}
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            <div className="space-y-1.5">
              <label htmlFor={`${formId}-link`} className="text-xs font-medium text-foreground">
                <T>Machine not listed?</T>
              </label>
              <Input
                id={`${formId}-link`}
                value={pairingLink}
                disabled={busy}
                placeholder={gt`Paste a link from Pair device on that machine`}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => {
                  setPairingLink(event.target.value);
                  setPairingError(null);
                }}
              />
              {pairingError === null ? null : (
                <p className="text-xs text-destructive">{pairingError}</p>
              )}
            </div>
            {outcomes.size > 0 && !busy && !waiting ? (
              <p role="status" className="text-xs text-muted-foreground">
                {summary.failed.length === 0
                  ? gt`${plural(
                      { linked: summary.linked },
                      {
                        one: part`Connected ${n} machine.`,
                        other: part`Connected ${n} machines.`,
                      },
                    )}`
                  : gt`Connected ${{ linked: summary.linked }} of ${{ total: outcomes.size }}. The ones that failed stay selected, so you can try them again.`}
                {oneWay > 0
                  ? ` ${gt`${plural(
                      { count: oneWay },
                      {
                        one: part`${n} machine could not link back.`,
                        other: part`${n} machines could not link back.`,
                      },
                    )}`}`
                  : null}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <DialogClose disabled={busy} render={<Button variant="outline" type="button" />}>
            {outcomes.size > 0 && !waiting ? gt`Done` : gt`Cancel`}
          </DialogClose>
          {outcomes.size > 0 && !busy && !waiting && chosen.length === 0 && !pasted ? null : (
            <Button
              form={formId}
              type="submit"
              disabled={busy || waiting || (chosen.length === 0 && !pasted)}
            >
              {busy || waiting
                ? gt`Connecting…`
                : chosen.length === 0
                  ? gt({ context: "button: connect the machine a pasted link names" })`Connect`
                  : gt`${plural(
                      { count: chosen.length + (pasted ? 1 : 0) },
                      {
                        one: part`Connect ${n} machine`,
                        other: part`Connect ${n} machines`,
                      },
                    )}`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
