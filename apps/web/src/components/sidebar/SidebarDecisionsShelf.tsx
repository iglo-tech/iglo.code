import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { Decision, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, useMessages } from "gt-react";
import { ScaleIcon } from "lucide-react";
import { useRef, useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { cn } from "~/lib/utils";
import { decisionsListAtom } from "../../state/decisions";
import { useThreadShell } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import {
  type DecisionEntry,
  decisionDeadlineLabel,
  decisionOutcomeLabel,
  decisionShelfModel,
} from "./decisionsShelf.logic";
import * as Schema from "effect/Schema";

const EXPANDED_KEY = "sidebar:decisions-shelf-expanded";

function entryKey(entry: DecisionEntry) {
  return `${entry.environmentId}:${entry.decision.id}`;
}

function ThreadTitle(props: { readonly threadRef: ScopedThreadRef }) {
  const thread = useThreadShell(props.threadRef);
  const gt = useGT();
  return <>{thread?.title ?? gt`Thread`}</>;
}

function DecisionRow(props: {
  readonly entry: DecisionEntry;
  readonly status: string;
  readonly onOpen: (entry: DecisionEntry) => void;
}) {
  const { decision, environmentId } = props.entry;
  const open = decision.status === "open";
  return (
    <li className="list-none py-0.5">
      <button
        type="button"
        data-testid="sidebar-decision-row"
        onClick={() => props.onOpen(props.entry)}
        className="w-full cursor-pointer rounded-md px-(--sidebar-row-content-inset) py-(--sidebar-content-inset) text-left text-sidebar-foreground outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <ScaleIcon
            aria-hidden
            className={cn(
              "size-3 shrink-0",
              open ? "text-warning-foreground" : "text-sidebar-muted-foreground",
            )}
          />
          <span className="min-w-0 flex-1 truncate text-xs font-medium text-secondary-label">
            <ThreadTitle threadRef={scopeThreadRef(environmentId, decision.threadId)} />
          </span>
          <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
            {props.status}
          </span>
        </span>
        <span
          className={cn(
            "mt-0.5 block truncate text-sm font-medium",
            open ? "text-foreground/90" : "text-sidebar-muted-foreground",
          )}
        >
          {decision.question}
        </span>
      </button>
    </li>
  );
}

function DecisionDialog(props: {
  readonly entry: DecisionEntry;
  readonly nowMs: number;
  readonly onClose: () => void;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const { decision, environmentId } = props.entry;
  const gt = useGT();
  const m = useMessages();
  const answer = useAtomCommand(serverEnvironment.answerDecision, {
    label: "answer decision",
    reportFailure: false,
  });
  const canAnswer = useAtomValue(serverEnvironment.answerDecision.permissionAtom(environmentId));
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Two clicks can land before a render.
  const inFlight = useRef(false);
  const open = decision.status === "open";
  const threadRef = scopeThreadRef(environmentId, decision.threadId);

  const send = async (optionId: string | null) => {
    if (inFlight.current) return;
    const note = text.trim();
    if (optionId === null && note === "") return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const result = await answer({
      environmentId,
      input: {
        decisionId: decision.id,
        ...(optionId === null ? {} : { optionId }),
        ...(note === "" ? {} : { text: note }),
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      props.onClose();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Could not answer.`);
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg" data-testid="decision-dialog">
        <DialogHeader>
          <DialogTitle>{decision.question}</DialogTitle>
          <DialogDescription>
            {open
              ? decisionDeadlineLabel(decision.deadlineAt, props.nowMs, m)
              : decisionOutcomeLabel(decision, m)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {decision.context ? (
              <p className="text-sm whitespace-pre-wrap text-muted-foreground">
                {decision.context}
              </p>
            ) : null}
            <ul className="flex flex-col gap-2">
              {decision.options.map((option) => {
                const recommended = option.id === decision.recommendedOptionId;
                const isDefault = option.id === decision.defaultOptionId;
                const chosen = decision.resolution?.optionId === option.id;
                return (
                  <li key={option.id} className="list-none">
                    <button
                      type="button"
                      data-testid="decision-option"
                      data-recommended={recommended || undefined}
                      disabled={!open || submitting || !canAnswer}
                      onClick={() => void send(option.id)}
                      className={cn(
                        "flex w-full flex-col gap-0.5 rounded-lg border px-3 py-2 text-left text-sm enabled:cursor-pointer enabled:hover:bg-accent disabled:opacity-80",
                        recommended ? "border-primary/60 bg-primary/5" : "border-border",
                        chosen && "ring-2 ring-primary",
                      )}
                    >
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-medium text-foreground">
                        {option.label}
                        {recommended ? (
                          <span className="text-xs font-medium text-primary">
                            <T>Recommended</T>
                          </span>
                        ) : null}
                        {isDefault ? (
                          <span className="text-xs font-normal text-muted-foreground">
                            <T>Default</T>
                          </span>
                        ) : null}
                      </span>
                      {option.detail ? (
                        <span className="text-xs text-muted-foreground">{option.detail}</span>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ul>
            {open ? (
              <Textarea
                value={text}
                onChange={(event) => setText(event.target.value)}
                placeholder={gt`Add a note, or answer in your own words`}
                aria-label={gt`Answer in your own words`}
                disabled={submitting || !canAnswer}
                rows={3}
              />
            ) : decision.resolution?.text ? (
              <p className="text-sm whitespace-pre-wrap text-foreground">
                {decision.resolution.text}
              </p>
            ) : null}
            {open && !canAnswer ? (
              <p className="text-xs text-muted-foreground">
                <T>This device's access cannot answer decisions.</T>
              </p>
            ) : null}
            {error ? <p className="text-sm text-destructive-foreground">{error}</p> : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              props.onClose();
              props.onOpenThread(threadRef);
            }}
          >
            <T>Open thread</T>
          </Button>
          {open ? (
            <Button
              type="button"
              disabled={submitting || !canAnswer || text.trim() === ""}
              onClick={() => void send(null)}
            >
              <T>Send answer</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Fork: the decision queue in the Inbox. Agents submit decisions here instead of asking in chat;
 * the answer goes back to the asking thread.
 */
export function SidebarDecisionsShelf(props: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly onOpenThread: (threadRef: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMinute = useNowMinute();
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const lists = useAtomValue(decisionsListAtom(environmentIdsKey(props.environmentIds)));
  const [expanded, setExpanded] = useLocalStorage(EXPANDED_KEY, true, Schema.Boolean);
  const [showHistory, setShowHistory] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const model = decisionShelfModel(
    lists.map((list, index) => ({
      environmentId: props.environmentIds[index]!,
      snapshot: AsyncResult.getOrElse(list, () => null),
    })),
  );
  if (model.open.length + model.resolved.length === 0) return null;
  const all = [...model.open, ...model.resolved];
  const selected = all.find((entry) => entryKey(entry) === selectedKey) ?? null;
  const statusOf = (decision: Decision) =>
    decision.status === "open"
      ? decisionDeadlineLabel(decision.deadlineAt, nowMs, m)
      : decisionOutcomeLabel(decision, m);
  return (
    <section data-testid="sidebar-decisions-shelf" className="mb-1">
      <div className="relative mx-0.5 h-8">
        <CollapsibleSectionHeader
          onClick={() => setExpanded(!expanded)}
          expanded={expanded}
          tone={model.open.length > 0 ? "emphasized" : "muted"}
          data-testid="sidebar-decisions-toggle"
          accessory={
            <span
              className="font-normal tabular-nums"
              aria-label={gt`${{ open: model.openCount }} of ${{ limit: model.limit }} open decisions`}
            >
              {model.openCount}/{model.limit}
            </span>
          }
        >
          <T>Decisions</T>
        </CollapsibleSectionHeader>
      </div>
      {expanded ? (
        <ul className="flex flex-col">
          {model.open.map((entry) => (
            <DecisionRow
              key={entryKey(entry)}
              entry={entry}
              status={statusOf(entry.decision)}
              onOpen={(next) => setSelectedKey(entryKey(next))}
            />
          ))}
          {model.resolved.length > 0 ? (
            <li className="list-none">
              <button
                type="button"
                data-testid="sidebar-decisions-history-toggle"
                onClick={() => setShowHistory(!showHistory)}
                className="w-full cursor-pointer rounded-md px-(--sidebar-row-content-inset) py-1 text-left text-xs text-sidebar-muted-foreground hover:bg-sidebar-row-hover"
              >
                {showHistory
                  ? gt`Hide answered`
                  : gt`Show answered (${{ count: model.resolved.length }})`}
              </button>
            </li>
          ) : null}
          {showHistory
            ? model.resolved.map((entry) => (
                <DecisionRow
                  key={entryKey(entry)}
                  entry={entry}
                  status={statusOf(entry.decision)}
                  onOpen={(next) => setSelectedKey(entryKey(next))}
                />
              ))
            : null}
        </ul>
      ) : null}
      {selected ? (
        <DecisionDialog
          key={entryKey(selected)}
          entry={selected}
          nowMs={nowMs}
          onClose={() => setSelectedKey(null)}
          onOpenThread={props.onOpenThread}
        />
      ) : null}
    </section>
  );
}
