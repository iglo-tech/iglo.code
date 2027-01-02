import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import {
  useEnvironmentMachines,
  useEnvironments,
  useEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useTextGenerationTargets } from "../../textGenerators";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { resolveBotModelPickerState } from "./botPickers.logic";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "../ui/select";
import { Button } from "../ui/button";

export function BotMachinePicker({
  value,
  onChange,
  compact = false,
}: {
  value: EnvironmentId | null;
  onChange: (id: EnvironmentId | null) => void;
  compact?: boolean;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const machines = useEnvironmentMachines();
  const label = (id: EnvironmentId | null) => (
    <span className="flex min-w-0 items-center gap-1.5">
      <EnvironmentMachineIcon kind={id ? (machines.get(id) ?? "server") : "server"} />
      <span className="truncate">
        {id
          ? (environments.find((e) => e.environmentId === id)?.label ?? gt`Unavailable`)
          : gt`Auto`}
      </span>
    </span>
  );
  return (
    <Select
      value={value ?? ""}
      onValueChange={(id) =>
        onChange(environments.find((e) => e.environmentId === id)?.environmentId ?? null)
      }
    >
      <SelectTrigger
        aria-label={gt`Machine`}
        variant={compact ? "ghost" : "default"}
        size={compact ? "compact" : "default"}
      >
        {label(value)}
      </SelectTrigger>
      <SelectPopup>
        <SelectItem value="">{label(null)}</SelectItem>
        {environments.map((e) => (
          <SelectItem key={e.environmentId} value={e.environmentId}>
            {label(e.environmentId)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

type ModelProps = {
  machine: EnvironmentId | null;
  role: "worker" | "router";
  value: ModelSelection | null;
  onChange: (model: ModelSelection) => void;
  /** Names the picker while nothing is chosen, where that does not mean an automatic choice. */
  emptyLabel?: string;
};
export function BotModelPicker(props: ModelProps) {
  const primary = usePrimaryEnvironmentId();
  const environmentId = props.role === "router" ? primary : (props.machine ?? primary);
  const gt = useGT();
  return environmentId ? (
    <ModelControl {...props} environmentId={environmentId} />
  ) : (
    <Button disabled size="sm" variant="ghost">
      {props.value?.model ?? props.emptyLabel ?? gt`Auto`}
    </Button>
  );
}
function ModelControl({
  environmentId,
  role,
  value,
  onChange,
  emptyLabel,
}: ModelProps & { environmentId: EnvironmentId }) {
  const gt = useGT();
  const providers = useEnvironmentProviders().get(environmentId) ?? [];
  const settings = useEnvironmentSettings(environmentId);
  const router = role === "router";
  const targets = useTextGenerationTargets({
    environmentId: router ? environmentId : null,
    settings,
    providers: router ? providers : [],
    projectId: null,
    selections: [value],
  });
  const entries = router ? targets.entries : providerInstanceEntriesFor(providers, settings, null);
  const { entry, seed, model, optionsModel } = resolveBotModelPickerState({ entries, value });
  const options = router
    ? getTextGenerationModelOptionsByInstance(
        settings,
        targets.providers,
        seed?.instanceId,
        optionsModel,
      )
    : getCustomModelOptionsByInstance(settings, providers, seed?.instanceId, optionsModel);
  const label = emptyLabel ?? (router ? gt`Router model` : gt`Primary model`);
  return (
    <>
      {seed ? (
        <ProviderModelPicker
          environmentId={environmentId}
          activeInstanceId={seed.instanceId}
          // Opening the list must not show a model as already chosen.
          model={emptyLabel !== undefined && value === null ? "" : model}
          lockedProvider={null}
          instanceEntries={entries}
          modelOptionsByInstance={options}
          settingLabel={label}
          {...(!value
            ? { triggerLabel: emptyLabel ?? gt`Auto` }
            : !entry
              ? { triggerLabel: value.model + " (" + gt`Unavailable` + ")" }
              : {})}
          onInstanceModelChange={(id, model) => onChange(pickModelSelection(value, id, model))}
        />
      ) : (
        <Button aria-label={label} disabled size="sm" variant="ghost">
          {value?.model ?? emptyLabel ?? gt`Unavailable`}
        </Button>
      )}
      {value && entry && (
        <TraitsPicker
          provider={entry.driverKind}
          models={entry.models}
          model={value.model}
          modelOptions={value.options ?? []}
          allowPromptInjectedEffort={!router}
          onModelOptionsChange={(options) =>
            onChange(createModelSelection(value.instanceId, value.model, options))
          }
        />
      )}
    </>
  );
}
