import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { getTextGenerationModelOptionsByInstance } from "../../modelSelection";
import { useTextGenerationTargets } from "../../textGenerators";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ThreadCompactionModelSettings({
  serverProviders,
}: {
  readonly serverProviders: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const compactionSelection = settings.threadCompactionModelSelection;
  const mixedCompactionModel = useScopedSettingsMixed(["threadCompactionModelSelection"]);
  const compactionTargets = useTextGenerationTargets({
    environmentId,
    settings,
    providers: serverProviders.filter(
      (provider) =>
        provider.supportsThreadCheckpoint === true && provider.supportsTextGeneration !== false,
    ),
    projectId: target?.projectId ?? null,
    selections: [compactionSelection],
  });
  const compactionDisabledReason = useScopedModelDisabledReason(
    "threadCompactionModelSelection",
    settings,
    compactionTargets.entries,
  );
  const compactionEntry = compactionTargets.entries.find(
    (entry) => entry.instanceId === compactionSelection?.instanceId,
  );
  const unavailableSelection =
    compactionSelection === null ? null : `${compactionSelection.model} (${gt`Unavailable`})`;
  const compactionSeed = compactionEntry ?? compactionTargets.entries[0];
  const compactionModel = compactionSelection?.model ?? compactionSeed?.models[0]?.slug ?? "";
  const compactionOptions = getTextGenerationModelOptionsByInstance(
    settings,
    compactionTargets.providers,
    compactionSeed?.instanceId,
    compactionModel,
  );
  return (
    <SettingsRow
      serverScoped
      settingKeys={["threadCompactionModelSelection"]}
      {...setting("thread-compaction-model")}
      description={gt`Summarizes long threads for compaction and while a provider is rate-limited. Selecting a model allows iglo.code to send conversation text and activity to it. Automatic retry uses native resume when the selected model is on the paused provider instance.`}
      resetAction={
        compactionSelection !== null || mixedCompactionModel ? (
          <SettingResetButton
            ariaLabel={gt`Clear thread compaction model`}
            onClick={() => updateSettings({ threadCompactionModelSelection: null })}
          />
        ) : null
      }
      control={
        compactionSeed ? (
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <ProviderModelPicker
              environmentId={environmentId}
              activeInstanceId={compactionSeed.instanceId}
              model={compactionModel}
              lockedProvider={null}
              instanceEntries={compactionTargets.entries}
              modelOptionsByInstance={compactionOptions}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              triggerAriaLabel={gt`Thread compaction model`}
              {...(mixedCompactionModel
                ? { triggerLabel: gt`Mixed` }
                : compactionSelection === null
                  ? { triggerLabel: gt`Not set` }
                  : !compactionEntry && unavailableSelection !== null
                    ? { triggerLabel: unavailableSelection }
                    : {})}
              getModelDisabledReason={compactionDisabledReason}
              onInstanceModelChange={(instanceId, model) => {
                if (!compactionDisabledReason(instanceId, model)) {
                  updateSettings({
                    threadCompactionModelSelection: pickModelSelection(
                      mixedCompactionModel ? null : compactionSelection,
                      instanceId,
                      model,
                    ),
                  });
                }
              }}
            />
            {compactionSelection && compactionEntry && !mixedCompactionModel ? (
              <TraitsPicker
                provider={compactionEntry.driverKind}
                models={compactionEntry.models}
                model={compactionSelection.model}
                modelOptions={compactionSelection.options ?? []}
                allowPromptInjectedEffort={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                onModelOptionsChange={(options) =>
                  updateSettings({
                    threadCompactionModelSelection: createModelSelection(
                      compactionSelection.instanceId,
                      compactionSelection.model,
                      options,
                    ),
                  })
                }
              />
            ) : null}
          </div>
        ) : (
          <span className="text-sm text-muted-foreground">
            {unavailableSelection ?? gt`No tool-free compaction models available.`}
          </span>
        )
      }
    />
  );
}
