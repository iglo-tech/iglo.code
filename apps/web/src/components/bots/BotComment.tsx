import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import type { Change, Note } from "./botCards.logic";

export function BotComment({
  note,
  change,
  disabled,
  focus,
}: {
  note: Note;
  change: (change: Change) => void;
  disabled: boolean;
  focus: boolean;
}) {
  const gt = useGT();
  const { previous, ...current } = note;
  const remove = () => change({ remove: note.id });
  const cancel = () =>
    previous === null
      ? remove()
      : change({ note: { ...current, comment: previous ?? note.comment } });
  const done = () => change({ note: current });
  return (
    <div className="min-w-0 basis-full space-y-1 border-s-2 border-primary/40 ps-3 text-sm">
      {"text" in note && (
        <blockquote
          dir="auto"
          className="text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground"
        >
          “{note.text}”
        </blockquote>
      )}
      {previous !== undefined ? (
        <Textarea
          size="sm"
          rows={2}
          autoFocus={focus}
          disabled={disabled}
          aria-label={gt`Comment`}
          placeholder={gt`Add a comment…`}
          value={note.comment}
          onChange={(event) => change({ note: { ...note, comment: event.currentTarget.value } })}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            }
          }}
        />
      ) : (
        <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">
          {note.comment}
        </p>
      )}
      <div className="flex items-center gap-1">
        {previous !== undefined ? (
          <>
            <Button
              size="xs"
              variant="secondary"
              disabled={disabled || !note.comment.trim()}
              onClick={done}
            >{gt`Done`}</Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={disabled}
              onClick={cancel}
            >{gt`Cancel`}</Button>
          </>
        ) : (
          <Button
            size="xs"
            variant="ghost"
            disabled={disabled}
            onClick={() => change({ note: { ...note, previous: note.comment } })}
          >{gt`Edit comment`}</Button>
        )}
        {previous !== null && (
          <Button
            variant="ghost"
            size="xs"
            disabled={disabled}
            onClick={remove}
          >{gt`Remove`}</Button>
        )}
      </div>
    </div>
  );
}
