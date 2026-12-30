import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceEntry } from "../../providerInstances";

export function resolveBotModelPickerState(input: {
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly value: ModelSelection | null;
}) {
  const entry = input.entries.find((candidate) => candidate.instanceId === input.value?.instanceId);
  const seed = entry ?? input.entries[0];
  const missingSelection = input.value !== null && entry === undefined;
  const model = missingSelection ? "" : (input.value?.model ?? seed?.models[0]?.slug ?? "");
  return {
    entry,
    seed,
    model,
    optionsModel: missingSelection ? null : model,
  };
}
