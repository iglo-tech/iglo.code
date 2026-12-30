import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { resolveBotModelPickerState } from "./botPickers.logic";

const instanceId = ProviderInstanceId.make("codex");
const entry = {
  instanceId,
  driverKind: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  models: [{ slug: "gpt-6-luna", name: "GPT-6 Luna", isCustom: false, capabilities: null }],
} as unknown as ProviderInstanceEntry;

describe("resolveBotModelPickerState", () => {
  it("does not apply an unavailable saved model to the fallback provider's options", () => {
    const value: ModelSelection = {
      instanceId: ProviderInstanceId.make("antigravity_firmowy"),
      model: "gemini-4-neon",
    };
    expect(resolveBotModelPickerState({ entries: [entry], value })).toMatchObject({
      entry: undefined,
      seed: entry,
      model: "",
      optionsModel: null,
    });
  });

  it("keeps an available saved selection and its effort options", () => {
    const value: ModelSelection = {
      instanceId,
      model: "gpt-6-luna",
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    expect(resolveBotModelPickerState({ entries: [entry], value })).toMatchObject({
      entry,
      seed: entry,
      model: "gpt-6-luna",
      optionsModel: "gpt-6-luna",
    });
  });

  it("seeds an empty selection from the first available model", () => {
    expect(resolveBotModelPickerState({ entries: [entry], value: null })).toMatchObject({
      entry: undefined,
      seed: entry,
      model: "gpt-6-luna",
      optionsModel: "gpt-6-luna",
    });
  });
});
