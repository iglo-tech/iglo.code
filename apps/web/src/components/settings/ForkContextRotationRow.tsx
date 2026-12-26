import { CONTEXT_ROTATION_RATIO_PRESETS } from "@t3tools/contracts/forkContextRotation";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { useGT } from "gt-react";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

const OFF = "off";

/** Fork: when a long thread is compacted, or moved to a fresh session with a handoff. */
export function ContextRotationRow() {
  return useOptionalSettingsScope() === null ? null : <ScopedContextRotationRow />;
}

function ScopedContextRotationRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const ratio = settings.contextRotationRatio;
  const defaultRatio = DEFAULT_UNIFIED_SETTINGS.contextRotationRatio;
  // A hand-edited ratio in range still shows in the picker.
  const options =
    ratio === null || CONTEXT_ROTATION_RATIO_PRESETS.some((preset) => preset === ratio)
      ? [...CONTEXT_ROTATION_RATIO_PRESETS]
      : [...CONTEXT_ROTATION_RATIO_PRESETS, ratio].toSorted((left, right) => left - right);
  const label = (value: number | null) =>
    value === null ? gt`Never` : gt`At ${{ percent: Math.round(value * 100) }}% of the window`;

  return (
    <SettingsRow
      serverScoped
      settingKeys={["contextRotationRatio"]}
      {...setting("rotate-long-threads")}
      description={gt`When an idle thread's context reaches this share of the model's window, compact it. Providers that cannot compact continue the next turn in a fresh session with a summary.`}
      resetAction={
        ratio !== defaultRatio ? (
          <SettingResetButton
            ariaLabel={gt`Reset compact long threads to default`}
            onClick={() => updateSettings({ contextRotationRatio: defaultRatio })}
          />
        ) : null
      }
      control={
        <Select
          value={ratio === null ? OFF : String(ratio)}
          onValueChange={(value) => {
            if (value === OFF) {
              updateSettings({ contextRotationRatio: null });
              return;
            }
            const next = options.find((candidate) => String(candidate) === value);
            if (next !== undefined) updateSettings({ contextRotationRatio: next });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Compact long threads`}>
            <SelectValue>{label(ratio)}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {options.map((value) => (
              <SelectItem hideIndicator key={value} value={String(value)}>
                {label(value)}
              </SelectItem>
            ))}
            <SelectItem hideIndicator value={OFF}>
              {label(null)}
            </SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}
