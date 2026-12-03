import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_DECISION_QUEUE_LIMIT, MAX_DECISION_QUEUE_LIMIT } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useState } from "react";

import { decisionsListAtom } from "../../state/decisions";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { ScopedSwitch } from "./ScopedSwitch";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

/** Fork: whether background agents ask the user through the decision queue, and how many at once. */
export function DecisionQueueRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const gt = useGT();
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("decision-queue")}
      settingKeys={["decisionQueueEnabled"]}
      description={gt`Agents working without you, in background, scheduled, or delegated threads, ask for decisions in the Inbox instead of waiting in chat. Turning it off hides the queue from agents; open decisions stay answerable.`}
      control={
        <ScopedSwitch
          settingKeys={["decisionQueueEnabled"]}
          checked={settings.decisionQueueEnabled}
          onCheckedChange={(checked) => updateSettings({ decisionQueueEnabled: Boolean(checked) })}
          aria-label={gt`Decision queue`}
        />
      }
    >
      {settings.decisionQueueEnabled ? (
        <div className="mt-2 mb-2 border-l-2 border-border/60 ps-3">
          <DecisionQueueLimitRow />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function DecisionQueueLimitRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["decisionQueueLimit"]);
  const { connectedEnvironments } = useSettingsScope();
  const gt = useGT();
  const queues = useAtomValue(
    decisionsListAtom(
      environmentIdsKey(connectedEnvironments.map((environment) => environment.environmentId)),
    ),
  );
  const openNow = Math.max(
    0,
    ...queues.map((queue) =>
      AsyncResult.getOrElse(
        AsyncResult.map(queue, (snapshot) => snapshot.openCount),
        () => 0,
      ),
    ),
  );
  const limit = settings.decisionQueueLimit;
  // The draft drives the warning before the value is committed.
  const [draft, setDraft] = useState<number | null>(null);
  const shown = draft ?? (mixed ? null : limit);
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("decision-queue-limit")}
      className="px-0 py-2 sm:px-0"
      settingKeys={["decisionQueueLimit"]}
      description={
        <>
          {gt`How many decisions can wait in the Inbox at once. When the queue is full, an agent continues with its default instead of asking.`}{" "}
          <span className="tabular-nums">{gt`Open now: ${{ count: openNow }}.`}</span>
          {shown !== null && shown < openNow ? (
            <span className="mt-1 block text-warning-foreground">
              {gt`That is below the decisions open now. They stay open, and agents cannot ask more until enough of them resolve.`}
            </span>
          ) : null}
        </>
      }
      resetAction={
        mixed || limit !== DEFAULT_DECISION_QUEUE_LIMIT ? (
          <SettingResetButton
            ariaLabel={gt`Reset open decisions limit to default`}
            onClick={() => {
              setDraft(null);
              updateSettings({ decisionQueueLimit: DEFAULT_DECISION_QUEUE_LIMIT });
            }}
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : limit}
            min={1}
            max={MAX_DECISION_QUEUE_LIMIT}
            format={NO_GROUPING}
            size="sm"
            onValueChange={(value) => setDraft(value)}
            onValueCommitted={(value) => {
              setDraft(null);
              if (value === null || !Number.isInteger(value) || (!mixed && value === limit)) return;
              updateSettings({ decisionQueueLimit: value });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Open decisions limit`}
                placeholder={mixed ? gt`Mixed` : undefined}
                onKeyDown={commitNumberFieldOnEnter}
              />
            </NumberFieldGroup>
          </NumberField>
        </div>
      }
    />
  );
}
