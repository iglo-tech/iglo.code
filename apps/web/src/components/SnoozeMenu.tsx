import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { T, useGT, useMessages } from "gt-react";
import { AlarmClockIcon } from "lucide-react";
import { useState } from "react";
import { useNowMinute } from "../hooks/useNowMinute";
import { requestCustomSnooze, type SnoozeChoice } from "./customSnoozeDialogStore";
import { pickSnoozePreset, resolveSnoozePresets, snoozeWakeLabel } from "./Sidebar.snooze";
import { MenuItem, MenuItemDetail, MenuSeparator } from "./ui/menu";

export function SnoozeWakeLabel(props: { snoozedUntil: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return snoozeWakeLabel(props.snoozedUntil, { now: `${nowMinute}:00.000Z` }, m);
}

export function SnoozeTime({ snoozedUntil }: { snoozedUntil: string | null }) {
  const gt = useGT();
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs text-info-foreground tabular-nums">
      <AlarmClockIcon aria-hidden className="size-3" />
      {snoozedUntil === null ? (
        gt({ context: "thread status" })`Snoozed`
      ) : (
        <SnoozeWakeLabel snoozedUntil={snoozedUntil} />
      )}
    </span>
  );
}

export function SnoozeMenuItems({
  environmentId,
  timestampFormat,
  onSnooze,
}: {
  environmentId: EnvironmentId;
  timestampFormat: TimestampFormat;
  onSnooze: (choice: SnoozeChoice) => void;
}) {
  const messages = useMessages();
  const [presets] = useState(() =>
    resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages),
  );
  return (
    <>
      {presets.map((preset) => (
        <MenuItem
          key={preset.id}
          onClick={(event) => {
            event.stopPropagation();
            const picked = pickSnoozePreset(
              presets,
              preset.id,
              timestampFormat,
              environmentId,
              messages,
            );
            if (picked) onSnooze(picked);
          }}
        >
          {preset.label}
          <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
        </MenuItem>
      ))}
      {presets.length > 0 ? <MenuSeparator /> : null}
      <MenuItem
        onClick={async (event) => {
          event.stopPropagation();
          const choice = await requestCustomSnooze();
          if (choice) onSnooze(choice);
        }}
      >
        <T>Custom…</T>
      </MenuItem>
    </>
  );
}
