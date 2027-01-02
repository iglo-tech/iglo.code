import { part, plural, useGT } from "gt-react";
import { BotIcon } from "lucide-react";

/** How many agents work on a machine now, set stronger than the job queue line beside it. */
export function WorkingAgentsLine({ count }: { readonly count: number }) {
  const gt = useGT();
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-xs font-semibold tabular-nums text-foreground">
      <BotIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">
        {gt`${plural({ count }, { one: part`${{ count }} agent working`, other: part`${{ count }} agents working` })}`}
      </span>
    </p>
  );
}
