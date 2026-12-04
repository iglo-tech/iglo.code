import {
  type EnvironmentId,
  type ForkRouterCandidate,
  type ForkRouterPreviewResult,
  type ForkRouterReason,
  type ForkRouterRouting,
  type MessageId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { groupTopicsByRole } from "@t3tools/client-runtime/state/forkRouter";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowRightIcon, PlusIcon, SendIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";

import { newMessageId } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useThreadShell, useThreadShells } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  closeForkRouter,
  forkRouterEnvironment,
  forkRouterMovesAtom,
  type ForkRouterRequest,
  useForkRouterDialog,
} from "../../state/forkRouter";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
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
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function ForkRouterDialogHost() {
  const request = useForkRouterDialog((state) => state.request);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environmentId = request?.environmentId ?? primaryEnvironmentId;
  if (request === null || environmentId === null) return null;
  return (
    <ForkRouterDialog
      // A new request starts from a clean dialog.
      key={`${environmentId}:${request.move?.messageId ?? "route"}`}
      request={request}
      environmentId={environmentId}
    />
  );
}

type Phase =
  | { readonly type: "idle" }
  | { readonly type: "routing" }
  | { readonly type: "choose"; readonly preview: ForkRouterPreviewResult }
  | { readonly type: "sending" }
  | {
      readonly type: "sent";
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly candidate: ForkRouterCandidate;
      readonly routing: ForkRouterRouting;
    }
  | { readonly type: "error"; readonly message: string };

const percent = (value: number) => `${Math.round(value * 100)}%`;

const errorMessage = (result: Parameters<typeof squashAtomCommandFailure>[0]) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : String(error);
};

function ForkRouterDialog({
  request,
  environmentId,
}: {
  readonly request: ForkRouterRequest;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const moving = request.move;
  const [text, setText] = useState(moving?.text ?? "");
  const [phase, setPhase] = useState<Phase>({ type: "idle" });
  // One message keeps one id until it is sent or edited, so sending again after an error is a
  // retry the server recognizes, never a second message.
  const [pendingMessageId, setPendingMessageId] = useState<MessageId | null>(null);
  const canOperate = useAtomValue(forkRouterEnvironment.send.permissionAtom(environmentId));
  const preview = useAtomCommand(forkRouterEnvironment.preview, { reportFailure: false });
  const send = useAtomCommand(forkRouterEnvironment.send, { reportFailure: false });
  const move = useAtomCommand(forkRouterEnvironment.move, { reportFailure: false });

  const openThread = (threadId: ThreadId) => {
    closeForkRouter();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  const deliver = async (candidate: ForkRouterCandidate, routing: ForkRouterRouting) => {
    setPhase({ type: "sending" });
    if (moving !== undefined) {
      const result = await move({
        environmentId,
        input: { threadId: moving.threadId, messageId: moving.messageId, target: candidate.target },
      });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setPhase({ type: "error", message: errorMessage(result) });
        }
        return;
      }
      appAtomRegistry.refresh(forkRouterMovesAtom(environmentId, moving.threadId));
      openThread(result.value.threadId);
      return;
    }
    const messageId = pendingMessageId ?? newMessageId();
    setPendingMessageId(messageId);
    const result = await send({
      environmentId,
      input: { text, target: candidate.target, routing, messageId },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        setPhase({ type: "error", message: errorMessage(result) });
      return;
    }
    setText("");
    setPendingMessageId(null);
    setPhase({
      type: "sent",
      threadId: result.value.threadId,
      messageId: result.value.messageId,
      text,
      candidate,
      routing,
    });
  };

  const route = async () => {
    if (text.trim() === "" || phase.type === "routing" || phase.type === "sending") return;
    setPhase({ type: "routing" });
    const result = await preview({
      environmentId,
      input: { text, ...(request.role === undefined ? {} : { role: request.role }) },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        setPhase({ type: "error", message: errorMessage(result) });
      return;
    }
    const routed = result.value;
    const candidates =
      moving === undefined
        ? routed.candidates
        : routed.candidates.filter(
            (candidate) =>
              candidate.target.type !== "thread" || candidate.target.threadId !== moving.threadId,
          );
    const best = candidates[0];
    // A move is a correction: the user always picks.
    if (moving === undefined && routed.decision === "route" && best !== undefined) {
      await deliver(best, {
        method: routed.method,
        ...(routed.classifier === undefined ? {} : { classifier: routed.classifier }),
        confidence: routed.confidence,
      });
      return;
    }
    setPhase({ type: "choose", preview: { ...routed, candidates } });
  };

  const choose = (candidate: ForkRouterCandidate, previewResult: ForkRouterPreviewResult) =>
    void deliver(candidate, {
      method: "choice",
      ...(previewResult.classifier === undefined ? {} : { classifier: previewResult.classifier }),
      confidence: candidate.confidence,
    });

  const reroute = (sent: Extract<Phase, { type: "sent" }>) =>
    openForkRouterMove(request, environmentId, sent);

  const busy = phase.type === "routing" || phase.type === "sending";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeForkRouter();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void route();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {moving === undefined ? <T>Route a message</T> : <T>Move message</T>}
            </DialogTitle>
            <DialogDescription>
              {moving === undefined ? (
                <T>
                  The router picks the agent by its role, then the topic it continues or a new one.
                  Below its confidence threshold, you choose.
                </T>
              ) : (
                <T>
                  Pick where this message belongs. It arrives there as a new message, and this
                  thread keeps a note that it moved.
                </T>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <Textarea
                aria-label={gt`Message`}
                value={text}
                readOnly={moving !== undefined}
                disabled={busy || !canOperate}
                placeholder={gt`What should an agent do?`}
                rows={3}
                onChange={(event) => {
                  setText(event.target.value);
                  setPendingMessageId(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void route();
                  }
                }}
              />
              <ForkRouterStatus
                phase={phase}
                environmentId={environmentId}
                onChoose={choose}
                onOpen={openThread}
                onReroute={reroute}
              />
              {phase.type === "idle" && moving === undefined && text.trim() === "" ? (
                <TopicsByRole environmentId={environmentId} onOpen={openThread} />
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeForkRouter}>
              <T>Close</T>
            </Button>
            <Button type="submit" disabled={busy || !canOperate || text.trim() === ""}>
              <SendIcon aria-hidden />
              {moving === undefined ? <T>Route</T> : <T>Find topics</T>}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function openForkRouterMove(
  request: ForkRouterRequest,
  environmentId: EnvironmentId,
  sent: Extract<Phase, { type: "sent" }>,
) {
  useForkRouterDialog.setState({
    request: {
      ...request,
      environmentId,
      move: { threadId: sent.threadId, messageId: sent.messageId, text: sent.text },
    },
  });
}

function ForkRouterStatus({
  phase,
  environmentId,
  onChoose,
  onOpen,
  onReroute,
}: {
  readonly phase: Phase;
  readonly environmentId: EnvironmentId;
  readonly onChoose: (candidate: ForkRouterCandidate, preview: ForkRouterPreviewResult) => void;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onReroute: (sent: Extract<Phase, { type: "sent" }>) => void;
}) {
  switch (phase.type) {
    case "idle":
      return null;
    case "routing":
      return (
        <p className="text-muted-foreground text-sm" role="status">
          <T>Routing…</T>
        </p>
      );
    case "sending":
      return (
        <p className="text-muted-foreground text-sm" role="status">
          <T>Sending…</T>
        </p>
      );
    case "error":
      return (
        <p className="text-destructive-foreground text-sm" role="alert">
          {phase.message}
        </p>
      );
    case "choose":
      return <ForkRouterChoiceList preview={phase.preview} onChoose={onChoose} />;
    case "sent":
      return (
        <ForkRouterSentNotice
          sent={phase}
          environmentId={environmentId}
          onOpen={onOpen}
          onReroute={onReroute}
        />
      );
  }
}

function ForkRouterSentNotice({
  sent,
  environmentId,
  onOpen,
  onReroute,
}: {
  readonly sent: Extract<Phase, { type: "sent" }>;
  readonly environmentId: EnvironmentId;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onReroute: (sent: Extract<Phase, { type: "sent" }>) => void;
}) {
  const gt = useGT();
  const shell = useThreadShell(scopeThreadRef(environmentId, sent.threadId));
  const role = sent.candidate.role ?? gt`no role`;
  const topic = shell?.title ?? sent.candidate.title;
  const confidence = sent.routing.confidence;
  return (
    <div
      className="flex flex-col gap-2 rounded-lg border bg-muted/40 p-3 text-sm"
      role="status"
      data-fork-router-sent
    >
      <p className="min-w-0">
        <span className="font-medium">{role}</span>
        <ArrowRightIcon aria-hidden className="mx-1 inline size-3.5" />
        <span className="break-words">{topic}</span>
        {confidence === undefined ? null : (
          <span className="ms-2 text-muted-foreground tabular-nums">{percent(confidence)}</span>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => onOpen(sent.threadId)} type="button">
          <T>Open topic</T>
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onReroute(sent)} type="button">
          <T>Wrong topic? Move…</T>
        </Button>
      </div>
    </div>
  );
}

function ForkRouterChoiceList({
  preview,
  onChoose,
}: {
  readonly preview: ForkRouterPreviewResult;
  readonly onChoose: (candidate: ForkRouterCandidate, preview: ForkRouterPreviewResult) => void;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-2" data-fork-router-choice>
      <p className="text-muted-foreground text-sm">
        <ForkRouterReasonText reason={preview.reason} confidence={preview.confidence} />
      </p>
      {preview.candidates.length === 0 ? null : (
        <ul className="flex flex-col gap-1" aria-label={gt`Where it can go`}>
          {preview.candidates.map((candidate) => (
            <li
              key={
                candidate.target.type === "thread"
                  ? candidate.target.threadId
                  : `new:${candidate.target.role}:${candidate.target.projectId}`
              }
            >
              <Button
                type="button"
                variant="outline"
                size="multiline"
                className="w-full justify-start text-start"
                onClick={() => onChoose(candidate, preview)}
              >
                {candidate.target.type === "new" ? <PlusIcon aria-hidden /> : null}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-medium">
                    {candidate.target.type === "new"
                      ? gt`New topic in ${{ project: candidate.projectTitle }}`
                      : candidate.title}
                  </span>
                  <span className="truncate text-muted-foreground text-xs">
                    {candidate.role ?? gt`no role`} · {candidate.projectTitle}
                  </span>
                </span>
                <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
                  {percent(candidate.confidence)}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The server says why it routed or asks as a code; the words are the user's language. */
function ForkRouterReasonText({
  reason,
  confidence,
}: {
  readonly reason: ForkRouterReason;
  readonly confidence: number;
}) {
  const gt = useGT();
  const role = reason.role ?? "";
  const otherRole = reason.otherRole ?? "";
  const topic = reason.topic ?? "";
  switch (reason.code) {
    case "reply":
      return gt`A reply goes to the topic it replies to.`;
    case "quote":
      return gt`The message quotes this topic.`;
    case "quote_other_role":
      return gt`The message quotes a topic of ${{ role }}, not ${{ otherRole }}. Pick where it goes.`;
    case "no_roles":
      return gt`No agent roles are set up. Set the roles folder in Settings → Threads → Agent roles.`;
    case "no_role_fits":
      return gt`No agent's description fits this message. Pick where it goes.`;
    case "unknown_topic":
      return gt`The classifier named a topic that does not exist. Pick where it goes.`;
    case "topic_other_role":
      return gt`The classifier picked agent ${{ role }} but a topic of ${{ otherRole }}. Pick where it goes.`;
    case "other_role":
      return gt`This reads like work for ${{ role }}, not ${{ otherRole }}. Pick where it goes.`;
    case "no_project":
      return gt`Agent ${{ role }} covers no project here, so it has nowhere to start a topic.`;
    case "several_projects":
      return gt`Agent ${{ role }} covers several projects. Pick the project for the new topic.`;
    case "below_threshold":
      return gt`The classifier is ${{ percent: percent(confidence) }} sure. Pick where it goes.`;
    case "new_topic":
      return gt`Starts a new topic for ${{ role }}.`;
    case "continues_topic":
      return gt`Continues ${{ role }}'s topic "${{ topic }}".`;
    case "model_failed": {
      const text = gt`No text generation model answered, so topics are ranked by matching words. Pick where it goes.`;
      if (reason.detail === undefined) return text;
      // The provider's own error, for whoever needs to fix the model setup.
      return (
        <Tooltip>
          <TooltipTrigger render={<span tabIndex={0} className="underline decoration-dotted" />}>
            {text}
          </TooltipTrigger>
          <TooltipPopup side="top">{reason.detail}</TooltipPopup>
        </Tooltip>
      );
    }
    case "model_unreadable":
      return gt`The text generation model's answer was unreadable, so topics are ranked by matching words. Pick where it goes.`;
  }
}

/** Open topics grouped under their agent role, from the thread list the client already has. */
function TopicsByRole({
  environmentId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const shells = useThreadShells();
  const groups = groupTopicsByRole(shells.filter((shell) => shell.environmentId === environmentId));
  if (groups.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label={gt`Topics by agent`}>
      <h3 className="font-medium text-muted-foreground text-xs">
        <T>Topics by agent</T>
      </h3>
      <div className="flex max-h-64 flex-col gap-2 overflow-y-auto">
        {groups.map((group) => (
          <div key={group.role} className="flex flex-col gap-0.5">
            <p className="font-medium text-sm">{group.role}</p>
            {group.topics.slice(0, 5).map((topic) => (
              <Button
                key={topic.threadId}
                type="button"
                size="sm"
                variant="ghost"
                className="justify-start"
                onClick={() => onOpen(topic.threadId)}
              >
                <span className="truncate">{topic.title}</span>
              </Button>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}
