import { DEFAULT_DECISION_QUEUE_LIMIT, MAX_DECISION_QUEUE_LIMIT } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "./commitNumberFieldOnEnter";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };

/** Fork: how many decisions agents may hold open in the decision queue at once. */
export function DecisionQueueLimitRow() {
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["decisionQueueLimit"]);
  const gt = useGT();
  const limit = settings.decisionQueueLimit;
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("decision-queue-limit")}
      settingKeys={["decisionQueueLimit"]}
      description={gt`How many decisions agents can wait on at once in the Inbox. When the queue is full, an agent continues with its default instead of asking.`}
      resetAction={
        mixed || limit !== DEFAULT_DECISION_QUEUE_LIMIT ? (
          <SettingResetButton
            ariaLabel={gt`Reset open decisions limit to default`}
            onClick={() => updateSettings({ decisionQueueLimit: DEFAULT_DECISION_QUEUE_LIMIT })}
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
            onValueCommitted={(value) => {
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
