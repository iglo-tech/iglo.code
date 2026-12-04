import { resolvePastedPath } from "@t3tools/shared/path";
import type { AgentRoleSourceStatus } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";

import { agentRolesListAtom } from "../../state/agentRoles";
import { useEnvironmentQuery } from "../../state/query";
import { ForkRouterThresholdRow } from "../forkRouter/ForkRouterThresholdRow";
import { DraftInput } from "../ui/draft-input";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

/** iglo.code fork: where the environment reads agent role files and the user profile. */
export function AgentRolesSettingsSection() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const { environment } = useSettingsScope();
  const listed = useEnvironmentQuery(
    environment ? agentRolesListAtom(environment.environmentId) : null,
  );
  const result = listed.data;

  const sourceStatus = (status: AgentRoleSourceStatus | undefined, message: string | undefined) => {
    switch (status) {
      case "missing":
      case "invalid":
        return <span className="text-destructive-foreground">{message ?? gt`Can't be used.`}</span>;
      default:
        return undefined;
    }
  };
  const count = result?.roles.length ?? 0;
  const rolesStatus =
    listed.error !== null ? (
      <span className="text-destructive-foreground">{listed.error}</span>
    ) : result === null || result.rolesDirectory.status === "unset" ? undefined : (
      <span className="flex flex-col gap-1">
        {result.rolesDirectory.status === "missing" ? (
          sourceStatus("missing", result.rolesDirectory.message)
        ) : (
          <span>
            {gt`${plural({ count }, { one: part`${{ count }} role loaded.`, other: part`${{ count }} roles loaded.` })}`}
          </span>
        )}
        {result.problems.map((problem) => (
          <span key={problem.file} className="text-destructive-foreground">
            {problem.file}: {problem.message}
          </span>
        ))}
      </span>
    );

  return (
    <SettingsSection id="agent-roles" title={gt`Agent roles`}>
      <SettingsRow
        serverScoped
        settingKeys={["forkRolesDirectory"]}
        {...setting("agent-roles-folder")}
        description={gt`A folder of role files, one Markdown file per role. A thread bound to a role gets the profile and that role in every session. Leave empty to turn roles off.`}
        status={rolesStatus}
        resetAction={
          settings.forkRolesDirectory !== "" ? (
            <SettingResetButton
              ariaLabel={gt`Clear the roles folder`}
              onClick={() => updateSettings({ forkRolesDirectory: "" })}
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-72"
            value={settings.forkRolesDirectory}
            onCommit={(next) => updateSettings({ forkRolesDirectory: next })}
            normalizeDraft={resolvePastedPath}
            placeholder="~/roles"
            spellCheck={false}
            aria-label={gt`Roles folder`}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["forkUserProfilePath"]}
        {...setting("agent-roles-profile")}
        description={gt`A Markdown file about you, sent ahead of the role. Optional.`}
        status={
          result === null ? undefined : sourceStatus(result.profile.status, result.profile.message)
        }
        resetAction={
          settings.forkUserProfilePath !== "" ? (
            <SettingResetButton
              ariaLabel={gt`Clear the user profile file`}
              onClick={() => updateSettings({ forkUserProfilePath: "" })}
            />
          ) : null
        }
        control={
          <DraftInput
            size="sm"
            className="w-full sm:w-72"
            value={settings.forkUserProfilePath}
            onCommit={(next) => updateSettings({ forkUserProfilePath: next })}
            normalizeDraft={resolvePastedPath}
            placeholder="~/profile.md"
            spellCheck={false}
            aria-label={gt`User profile file`}
          />
        }
      />
      <ForkRouterThresholdRow />
    </SettingsSection>
  );
}
