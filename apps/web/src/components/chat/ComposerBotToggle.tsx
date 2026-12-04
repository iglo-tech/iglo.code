import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { draftBotAtom } from "../../state/botDraft";
import { Switch } from "../ui/switch";

/**
 * iglo.code fork: the new-thread switch between a normal thread and a bot. Off on every draft;
 * on, the first message defines the bot's role and first task.
 */
export const ComposerBotToggle = memo(function ComposerBotToggle(props: {
  readonly draftId: string;
  readonly disabled?: boolean;
}) {
  const gt = useGT();
  const checked = useAtomValue(draftBotAtom(props.draftId));
  const setChecked = useAtomSet(draftBotAtom(props.draftId));
  return (
    <label
      data-composer-bot-toggle
      className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 px-1.75 text-muted-foreground text-sm sm:text-xs"
    >
      <Switch
        size="sm"
        checked={checked}
        disabled={props.disabled === true}
        aria-label={gt`Start a bot`}
        onCheckedChange={(next) => setChecked(Boolean(next))}
      />
      <span className={checked ? "font-medium text-foreground" : undefined}>{gt`Bot`}</span>
    </label>
  );
});
