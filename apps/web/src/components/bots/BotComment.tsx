import { useLayoutEffect, useRef, type RefObject } from "react";
import { useGT } from "gt-react";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import type { Change, Note } from "./botCards.logic";

export type CommentFocus = { id: string; start: number; end: number } | null;
export function BotComment({
  note,
  change,
  disabled,
  focusRef,
  onEdit,
}: {
  note: Note;
  change: (change: Change) => void;
  disabled: boolean;
  focusRef: RefObject<CommentFocus>;
  onEdit: (note: Note) => void;
}) {
  const gt = useGT();
  const { previous, ...current } = note;
  const input = useRef<HTMLTextAreaElement>(null);
  const editing = previous !== undefined;
  const id = note.id;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A refreshed card can move a focused editor from its item to a quote.
  useLayoutEffect(() => {
    const node = input.current;
    if (!editing || !node) return;
    if (focusRef.current?.id === id) {
      const { start, end } = focusRef.current;
      focusRef.current = null;
      node.focus();
      node.setSelectionRange(start, end);
    }
    return () => {
      if (node.ownerDocument.activeElement === node) {
        focusRef.current = { id, start: node.selectionStart, end: node.selectionEnd };
      }
    };
  }, [editing, id, focusRef]);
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
          ref={input}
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
            onClick={() => onEdit({ ...note, previous: note.comment })}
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
