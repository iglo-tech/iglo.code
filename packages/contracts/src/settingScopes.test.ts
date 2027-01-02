import { assert, it } from "@effect/vitest";

import { ProviderInstanceConfig } from "./providerInstance.ts";
import {
  CLIENT_SETTING_SCOPES,
  MEMORY_SETTING_SCOPES,
  PROVIDER_INSTANCE_SCOPES,
  SERVER_SETTING_SCOPES,
} from "./settingScopes.ts";
import { ClientSettingsSchema, MemorySettings, ServerSettings } from "./settings.ts";

it("every settings field says where it applies", () => {
  const tables = [
    ["CLIENT_SETTING_SCOPES", ClientSettingsSchema.fields, CLIENT_SETTING_SCOPES],
    ["SERVER_SETTING_SCOPES", ServerSettings.fields, SERVER_SETTING_SCOPES],
    ["PROVIDER_INSTANCE_SCOPES", ProviderInstanceConfig.fields, PROVIDER_INSTANCE_SCOPES],
    ["MEMORY_SETTING_SCOPES", MemorySettings.fields, MEMORY_SETTING_SCOPES],
  ] as const;
  const problems = tables.flatMap(([table, fields, scopes]) => [
    ...Object.keys(fields)
      .filter((key) => !Object.hasOwn(scopes, key))
      .map(
        (key) =>
          `"${key}" has no scope. Add it to ${table} in packages/contracts/src/settingScopes.ts: "shared" unless it has a concrete reason to stay on one machine.`,
      ),
    ...Object.entries(scopes)
      .filter(([, scope]) => scope !== "shared" && !Object.values(scope).join("").trim())
      .map(([key]) => `"${key}" in ${table} needs a reason.`),
  ]);
  assert.deepStrictEqual(problems, []);
});
