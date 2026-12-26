import { useAtomValue } from "@effect/atom-react";
import { AuthPreviewOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PreviewProfileUse } from "@t3tools/contracts/preview";
import { T, useGT } from "gt-react";
import { LockKeyhole, UserRound, UsersRound } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { previewEnvironment } from "~/state/preview";
import { useEnvironmentScope } from "~/state/session";

export interface ArdiaChoice {
  ardiaProfileId: string;
  exclusive: boolean;
}

interface Choices {
  environmentId: EnvironmentId;
  onOpen: (choice: ArdiaChoice) => void;
}

export function ArdiaProfileItems({ environmentId, onOpen }: Choices) {
  const profiles = useAtomValue(previewEnvironment.profiles({ environmentId, input: {} }));
  const [exclusive, setExclusive] = useState(false);
  return (
    <MenuGroup>
      <MenuGroupLabel>
        <T>New tab in Ardia</T>
      </MenuGroupLabel>
      {profiles._tag === "Success" ? (
        <>
          <MenuCheckboxItem
            variant="switch"
            checked={exclusive}
            closeOnClick={false}
            onCheckedChange={setExclusive}
          >
            <T>Reserve on open</T>
          </MenuCheckboxItem>
          {profiles.value.map(({ id, name }) => (
            <MenuItem key={id} onClick={() => onOpen({ ardiaProfileId: id, exclusive })}>
              {exclusive ? <LockKeyhole /> : <UserRound />}
              <span className="truncate" dir="auto">
                {name}
              </span>
              {profiles.value.some((p) => p.name === name && p.id !== id) ? (
                <code className="text-xs">{id}</code>
              ) : null}
            </MenuItem>
          ))}
        </>
      ) : profiles._tag === "Failure" ? (
        <MenuItem disabled>
          <T>Ardia profiles unavailable</T>
        </MenuItem>
      ) : (
        <MenuItem disabled>
          <T>Loading profiles…</T>
        </MenuItem>
      )}
    </MenuGroup>
  );
}

export function ArdiaProfileMenu({
  environmentId,
  profile,
  onReserve,
  onOpen,
}: Choices & {
  profile: PreviewProfileUse;
  onReserve: (exclusive: boolean) => void;
}) {
  const gt = useGT();
  const canOperate = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const Icon = profile.exclusive ? LockKeyhole : profile.shared ? UsersRound : UserRound;
  const usage = profile.exclusive
    ? gt`Reserved for this thread`
    : profile.shared
      ? gt`Also used by another thread`
      : gt`Only this thread`;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            type="button"
            size="xs"
            variant="ghost"
            title={usage}
            aria-label={gt`Ardia profile ${{ name: profile.name }} · ${{ usage }}`}
          />
        }
      >
        <Icon />
        <span className="max-w-16 truncate sm:max-w-20" dir="auto">
          {profile.name}
        </span>
      </MenuTrigger>
      <MenuPopup align="start" className="w-64">
        <div className="space-y-1 px-2 py-1.5">
          <div className="flex items-center gap-2 text-sm font-medium">
            <Icon className="size-4 shrink-0" />
            <bdi className="break-all">{profile.name}</bdi>
          </div>
          <div className="text-xs text-muted-foreground">{usage}</div>
          {profile.shared ? (
            <div className="text-xs text-muted-foreground">
              <T>
                Signing out affects other threads. Choose another profile or wait for the other tabs
                to close.
              </T>
            </div>
          ) : null}
        </div>
        {canOperate ? (
          <>
            <MenuCheckboxItem
              variant="switch"
              checked={profile.exclusive}
              disabled={profile.shared}
              onCheckedChange={onReserve}
            >
              <T>Reserve for this thread</T>
            </MenuCheckboxItem>
            <MenuSeparator />
            <ArdiaProfileItems environmentId={environmentId} onOpen={onOpen} />
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
