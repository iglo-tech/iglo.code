import { useGT } from "gt-react";
import { useRef, useState, type ReactElement } from "react";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Textarea } from "../ui/textarea";
import { Button } from "../ui/button";

export function BotComment({
  children,
  anchor,
  text,
  comment,
  onSave,
  onRemove,
  onClose,
}: {
  children?: ReactElement;
  anchor?: Range;
  text: string;
  comment?: string | undefined;
  onSave: (value: string) => void;
  onRemove?: (() => void) | undefined;
  onClose?: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(!!anchor);
  const input = useRef<HTMLTextAreaElement>(null);
  const close = () => {
    setOpen(false);
    onClose?.();
  };
  const save = () => {
    const value = input.current?.value.trim() ?? "";
    if (!value && !anchor && !onRemove) return;
    onSave(value);
    close();
  };
  return (
    <Popover open={open} onOpenChange={(next) => (next ? setOpen(true) : close())}>
      {children && <PopoverTrigger render={children} />}
      <PopoverPopup anchor={anchor} side="top" width="md" padding="compact" initialFocus={input}>
        <div className="space-y-2">
          <blockquote className="line-clamp-3 border-s-2 ps-2 text-xs wrap-anywhere text-muted-foreground">
            {text}
          </blockquote>
          <Textarea
            ref={input}
            size="sm"
            placeholder={gt`Add a comment…`}
            defaultValue={comment}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.stopPropagation();
                save();
              }
            }}
          />
          <div className="flex items-center justify-end gap-1">
            {onRemove && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  onRemove();
                  close();
                }}
              >{gt`Remove`}</Button>
            )}
            <Button size="xs" variant="ghost" onClick={close}>{gt`Cancel`}</Button>
            <Button size="xs" onClick={save}>{gt`Save`}</Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
