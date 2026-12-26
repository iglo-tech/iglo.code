import { useGT, plural, part } from "gt-react";
import type { AnswerInput } from "@t3tools/contracts/bots";
import { Button } from "../ui/button";
import type { stagedGroups } from "./botAnswerTray.logic";
export function BotAnswerTray({
  groups,
  edit,
  remove,
  send,
  batch,
  disabled,
}: {
  groups: ReturnType<typeof stagedGroups>;
  edit: (id: string) => void;
  remove: (id: string) => void;
  send: (input: typeof AnswerInput.Type) => void;
  batch: (entries: [typeof AnswerInput.Type, ...(typeof AnswerInput.Type)[]]) => void;
  disabled: boolean;
}) {
  const gt = useGT();
  const rows = Array.from(groups.values());
  const entries = rows.flat().map((row) => row.input);
  const [first, ...rest] = entries;
  if (!first) return null;
  const count = entries.length;
  return (
    <section className="sticky bottom-0 max-h-[35dvh] overflow-y-auto scrollbar-gutter-both border-t bg-background shadow-sm">
      <div className="mx-auto max-w-3xl space-y-2 p-4">
        {rows.map((group) => (
          <div key={group[0]?.card.id} className="space-y-1 border-s-2 ps-2">
            {group.map(({ card, input, summary }) => (
              <div
                key={card.id}
                className="flex flex-col gap-1.5 text-xs sm:flex-row sm:items-center"
              >
                <div className="min-w-0 sm:flex-1">
                  <p className="truncate font-medium">{card.title}</p>
                  <p className="truncate text-muted-foreground">{summary}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={disabled}
                    onClick={() => send(input)}
                  >{gt`Send now`}</Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={disabled}
                    onClick={() => edit(card.id)}
                  >{gt`Edit`}</Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={disabled}
                    onClick={() => remove(card.id)}
                  >{gt`Remove`}</Button>
                </div>
              </div>
            ))}
          </div>
        ))}
        <div className="flex justify-end">
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => batch([first, ...rest])}
          >{gt`${plural({ count }, { one: part`Send ${{ count }} answer`, other: part`Send ${{ count }} answers` })}`}</Button>
        </div>
      </div>
    </section>
  );
}
