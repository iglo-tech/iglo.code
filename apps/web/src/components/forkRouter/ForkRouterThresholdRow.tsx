import { FORK_ROUTER_DEFAULT_CONFIDENCE_THRESHOLD } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { NumberField, NumberFieldGroup, NumberFieldInput } from "../ui/number-field";
import { commitNumberFieldOnEnter } from "../settings/commitNumberFieldOnEnter";
import { SettingResetButton, SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "../settings/useScopedSettings";

const NO_GROUPING: Intl.NumberFormatOptions = { useGrouping: false };
const toPercent = (value: number) => Math.round(value * 100);

/** iglo.code fork: the confidence below which the global input router asks the user to choose. */
export function ForkRouterThresholdRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["forkRouterConfidenceThreshold"]);
  const percent = toPercent(settings.forkRouterConfidenceThreshold);
  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("agent-router-threshold")}
      settingKeys={["forkRouterConfidenceThreshold"]}
      description={gt`Route a message (sidebar, command palette) picks an agent and topic. Below this confidence it asks you to choose.`}
      resetAction={
        mixed || percent !== toPercent(FORK_ROUTER_DEFAULT_CONFIDENCE_THRESHOLD) ? (
          <SettingResetButton
            ariaLabel={gt`Reset the router confidence`}
            onClick={() =>
              updateSettings({
                forkRouterConfidenceThreshold: FORK_ROUTER_DEFAULT_CONFIDENCE_THRESHOLD,
              })
            }
          />
        ) : null
      }
      control={
        <div className="w-24">
          <NumberField
            value={mixed ? null : percent}
            min={0}
            max={100}
            format={NO_GROUPING}
            size="sm"
            onValueCommitted={(value) => {
              if (value === null || !Number.isInteger(value) || (!mixed && value === percent)) {
                return;
              }
              updateSettings({ forkRouterConfidenceThreshold: value / 100 });
            }}
          >
            <NumberFieldGroup>
              <NumberFieldInput
                aria-label={gt`Router confidence threshold, in percent`}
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
