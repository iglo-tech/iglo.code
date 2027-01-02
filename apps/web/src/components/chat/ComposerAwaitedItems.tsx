import type { ComposerDraftItem } from "@t3tools/contracts/composerDraft";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { PierreEntryIcon } from "./PierreEntryIcon";

/** What another device added to this draft and this one cannot show yet. */
export function ComposerAwaitedItems({
  items,
  failed,
  resolvedTheme,
  onRetry,
  onRemove,
}: {
  readonly items: ReadonlyArray<ComposerDraftItem>;
  readonly failed: ReadonlySet<string>;
  readonly resolvedTheme: "light" | "dark";
  readonly onRetry: (attachmentId: string) => void;
  readonly onRemove: (contextId: string) => void;
}) {
  const gt = useGT();
  return (
    <div className="mb-3 flex flex-col gap-1">
      {items.map(({ contextId, label, attachmentId }) => {
        const loadFailed = attachmentId !== undefined && failed.has(attachmentId);
        return (
          <div key={contextId} className="flex min-w-0 items-center gap-2 py-1 text-sm">
            <PierreEntryIcon pathValue={label} kind="file" theme={resolvedTheme} />
            <span dir={textDirection(label)} className="min-w-0 flex-1 truncate text-foreground">
              {label}
            </span>
            <span className="shrink-0 text-xs text-secondary-label">
              {attachmentId === undefined
                ? gt`Still on your other device`
                : loadFailed
                  ? gt`Could not load`
                  : gt`Loading…`}
            </span>
            {loadFailed ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => onRetry(attachmentId)}
                    aria-label={gt`Load ${{ name: label }} again`}
                  />
                }
                label={gt`Try again`}
              >
                <RefreshIcon />
              </SharedTooltipTrigger>
            ) : null}
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => onRemove(contextId)}
              aria-label={gt`Remove ${{ name: label }}`}
            >
              <XIcon />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
