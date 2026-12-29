import { isIndefiniteSnooze } from "@t3tools/client-runtime/state/thread-settled";
import type { BotCardRecord, StatusInput } from "@t3tools/contracts/bots";
import { T, useGT } from "gt-react";
import { useClientSettings } from "../../hooks/useSettings";
import { SnoozeMenuItems, SnoozeTime } from "../SnoozeMenu";
import { MenuItem, MenuSub, MenuSubPopup, MenuSubTrigger } from "../ui/menu";

export type CardMove = (input: Omit<typeof StatusInput.Type, "cardId">) => void;

export function BotCardWakeTime({ card }: { card: BotCardRecord }) {
  return (
    <SnoozeTime
      snoozedUntil={card.snoozedUntil == null ? null : new Date(card.snoozedUntil).toISOString()}
    />
  );
}

export function BotCardSnooze({ card, move }: { card: BotCardRecord; move: CardMove }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  return (
    <>
      {card.status === "later" && (
        <MenuItem onClick={() => move({ status: "open" })}>{gt({
          context: "verb, thread action",
        })`Unsnooze`}</MenuItem>
      )}
      <MenuSub>
        <MenuSubTrigger>
          <T context="verb">Snooze</T>
        </MenuSubTrigger>
        <MenuSubPopup>
          <SnoozeMenuItems
            environmentId={card.environmentId}
            timestampFormat={timestampFormat}
            onSnooze={({ snoozedUntil }) =>
              move({
                status: "later",
                snoozedUntil: isIndefiniteSnooze(snoozedUntil) ? null : Date.parse(snoozedUntil),
              })
            }
          />
        </MenuSubPopup>
      </MenuSub>
    </>
  );
}
