import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadHandoffOption } from "@t3tools/contracts/rpc";
import { T, useGT } from "gt-react";
import { PlusIcon, ScaleIcon } from "lucide-react";
import { memo } from "react";

import { shortcutLabelForCommand } from "~/keybindings";
import { cn } from "~/lib/utils";
import { useEnvironment, useEnvironmentMachines } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { useAtomCommand } from "~/state/use-atom-command";
import type { AddProjectTarget } from "~/hooks/useAddProjectTargets";
import { ADD_TO_MACHINE_LABEL_CLASS, type EnvironmentOption } from "../BranchToolbar.logic";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";

const AUTO_VALUE = "action:auto";

/** A new thread picks where it starts; a started one moves there at once. */
export type ComposerMachinePickerTarget =
  | {
      readonly kind: "draft";
      readonly availableEnvironments: readonly EnvironmentOption[];
      readonly onEnvironmentChange?: ((environmentId: EnvironmentId) => void) | undefined;
      readonly autoEnvironmentLabel?: string | undefined;
      readonly onAutoEnvironment?: (() => void) | undefined;
      readonly addTargets: readonly AddProjectTarget[];
      readonly onAddToMachine: (environmentId: EnvironmentId) => void;
    }
  | {
      readonly kind: "thread";
      readonly threadRef: ScopedThreadRef;
      /** The server refuses a move while a turn or a background subagent runs. */
      readonly busy: boolean;
    };

/**
 * The machine chip beside the model picker. It names the machine the thread runs on; choosing
 * another starts a new thread there or moves this one there, with no confirmation.
 */
export interface ComposerMachinePickerProps {
  readonly environmentId: EnvironmentId;
  readonly target: ComposerMachinePickerTarget;
  readonly disabled?: boolean;
}

export const ComposerMachinePicker = memo(function ComposerMachinePicker(
  props: ComposerMachinePickerProps & { size: ComposerControlSize },
) {
  const gt = useGT();
  const { environmentId, target, size } = props;
  const machines = useEnvironmentMachines();
  const environment = useEnvironment(environmentId);
  const composerFloatingLayerProps = useComposerMenuProps();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.host",
  );
  const canMove = useAtomValue(canMoveThreadsAtom(environmentId));
  const draftOption =
    target.kind === "draft"
      ? (target.availableEnvironments.find((env) => env.environmentId === environmentId) ?? null)
      : null;
  const autoLabel = target.kind === "draft" ? target.autoEnvironmentLabel : undefined;
  const label = autoLabel ?? draftOption?.label ?? environment?.label ?? gt`This machine`;
  const machine = draftOption?.machine ?? machines.get(environmentId) ?? "server";
  const pickable =
    target.kind === "draft"
      ? target.onEnvironmentChange !== undefined || target.addTargets.length > 0
      : canMove;

  const content = (
    <>
      {autoLabel ? (
        <ScaleIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <EnvironmentMachineIcon kind={machine} className="size-3.5 shrink-0" />
      )}
      <span
        data-composer-control-label
        className="hidden max-w-36 truncate @lg/composer-surface:inline"
      >
        {label}
      </span>
    </>
  );
  const tooltip = (
    <>
      {label}
      {pickable && shortcutLabel ? ` · ${shortcutLabel}` : null}
    </>
  );

  if (!pickable) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            data-composer-machine-picker
            className="inline-flex h-7 shrink-0 items-center gap-1.5 px-1.75 text-muted-foreground/70 text-sm sm:text-xs"
          />
        }
        label={label}
      >
        {content}
      </SharedTooltipTrigger>
    );
  }

  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            disabled={props.disabled}
            render={
              <ComposerControl
                size={size}
                data-composer-machine-picker
                data-composer-shortcut="composer.host"
                aria-label={gt`Machine: ${{ machine: label }}`}
                className={cn(
                  "ps-1.5",
                  "data-popup-open:bg-accent data-popup-open:text-foreground",
                )}
              />
            }
          />
        }
        label={tooltip}
      >
        {content}
      </SharedTooltipTrigger>
      <MenuPopup align="start" side="top" {...composerFloatingLayerProps}>
        {target.kind === "draft" ? (
          <DraftMachineItems environmentId={environmentId} target={target} />
        ) : (
          <MoveMachineItems environmentId={environmentId} label={label} target={target} />
        )}
      </MenuPopup>
    </Menu>
  );
});

function MachineRowLabel(props: {
  kind: Parameters<typeof EnvironmentMachineIcon>[0]["kind"];
  label: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind={props.kind} className="size-3" />
      <span className="min-w-0 truncate">{props.label}</span>
    </span>
  );
}

function DraftMachineItems(props: {
  environmentId: EnvironmentId;
  target: Extract<ComposerMachinePickerTarget, { kind: "draft" }>;
}) {
  const gt = useGT();
  const { target } = props;
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <T>Run on</T>
      </MenuGroupLabel>
      <MenuRadioGroup
        className="scrollbar-gutter-stable max-h-[min(18rem,var(--available-height))] overflow-y-auto overscroll-y-contain"
        value={target.autoEnvironmentLabel ? AUTO_VALUE : props.environmentId}
        onValueChange={(value) =>
          value === AUTO_VALUE
            ? target.onAutoEnvironment?.()
            : target.onEnvironmentChange?.(value as EnvironmentId)
        }
      >
        {target.onAutoEnvironment ? (
          <MenuRadioItem value={AUTO_VALUE} closeOnClick>
            <span className="flex min-w-0 items-center gap-1.5">
              <ScaleIcon className="size-3" aria-hidden="true" />
              <span className="min-w-0 truncate">
                {target.autoEnvironmentLabel ?? gt`Auto balance`}
              </span>
            </span>
          </MenuRadioItem>
        ) : null}
        {target.availableEnvironments.map((env) => (
          <MenuRadioItem
            key={env.environmentId}
            value={env.environmentId}
            disabled={!target.onEnvironmentChange && env.environmentId !== props.environmentId}
            closeOnClick
          >
            <MachineRowLabel kind={env.machine} label={env.label} />
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      {target.addTargets.length > 0 ? (
        <MenuSub>
          <MenuSubTrigger>
            <span className={ADD_TO_MACHINE_LABEL_CLASS}>
              <PlusIcon className="size-3" />
              <span className="min-w-0 truncate">
                <T>Add to another machine</T>
              </span>
            </span>
          </MenuSubTrigger>
          <MenuSubPopup>
            {target.addTargets.map((env) => (
              <MenuItem
                key={env.environmentId}
                onClick={() => target.onAddToMachine(env.environmentId)}
              >
                <MachineRowLabel kind={env.machine} label={env.label} />
              </MenuItem>
            ))}
          </MenuSubPopup>
        </MenuSub>
      ) : null}
    </MenuGroup>
  );
}

/** Mounted only while the menu is open: listing targets asks every linked machine. */
function MoveMachineItems(props: {
  environmentId: EnvironmentId;
  label: string;
  target: Extract<ComposerMachinePickerTarget, { kind: "thread" }>;
}) {
  const gt = useGT();
  const machines = useEnvironmentMachines();
  const { threadRef, busy } = props.target;
  const targets = useEnvironmentQuery(
    threadHandoffEnvironment.options({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  const start = useAtomCommand(threadHandoffEnvironment.start, { reportFailure: false });

  // The thread's own notice follows the move from here; only a refusal needs saying.
  const move = (option: ThreadHandoffOption, projectId?: ProjectId) => {
    void start({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        environmentId: option.environmentId,
        ...(projectId === undefined ? {} : { projectId }),
      },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not move the thread to ${{ machine: option.label }}`,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    });
  };

  const options = targets.data?.options ?? [];
  return (
    <MenuGroup>
      <MenuGroupLabel>{busy ? gt`Stop the agent to move this thread` : gt`Move to`}</MenuGroupLabel>
      <MenuRadioGroup value={props.environmentId}>
        <MenuRadioItem value={props.environmentId}>
          <MachineRowLabel
            kind={machines.get(props.environmentId) ?? "server"}
            label={props.label}
          />
        </MenuRadioItem>
      </MenuRadioGroup>
      <MenuSeparator />
      {targets.data === null && targets.error === null ? (
        <div className="flex items-center gap-2 px-2 py-1.5 text-muted-foreground text-xs">
          <Spinner size="sm" />
          <T>Asking linked machines…</T>
        </div>
      ) : targets.data === null ? (
        <div role="alert" className="max-w-64 px-2 py-1.5 text-destructive text-xs">
          {targets.error}
        </div>
      ) : options.length === 0 ? (
        <div className="max-w-64 px-2 py-1.5 text-muted-foreground text-xs">
          <T>No linked machines. Link one in Settings → Connections.</T>
        </div>
      ) : (
        options.map((option) => {
          const row = (
            <MachineRowLabel
              kind={machines.get(option.environmentId) ?? "server"}
              label={option.label}
            />
          );
          if (option.projectChoices && option.projectChoices.length > 0) {
            return (
              <MenuSub key={option.environmentId}>
                <MenuSubTrigger disabled={busy}>{row}</MenuSubTrigger>
                <MenuSubPopup>
                  {option.projectChoices.map((project) => (
                    <MenuItem key={project.id} onClick={() => move(option, project.id)}>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">{project.title}</span>
                        <span className="truncate text-muted-foreground text-xs">
                          {project.workspaceRoot}
                        </span>
                      </span>
                    </MenuItem>
                  ))}
                </MenuSubPopup>
              </MenuSub>
            );
          }
          return (
            <MenuItem
              key={option.environmentId}
              disabled={busy || option.reason !== null}
              onClick={() => move(option)}
            >
              <span className="flex min-w-0 max-w-64 flex-col">
                {row}
                {option.reason === null ? null : (
                  <span className="text-muted-foreground text-xs">{option.reason}</span>
                )}
              </span>
            </MenuItem>
          );
        })
      )}
    </MenuGroup>
  );
}
