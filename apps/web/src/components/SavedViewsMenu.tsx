import { T, useGT, useMessages, select } from "gt-react";
import { BookmarkIcon, CheckIcon, ChevronDownIcon, PlusIcon } from "lucide-react";
import { useId, useState } from "react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SAVED_VIEW_NAME_MAX_LENGTH,
  savedViewNameError,
  savedViewSelection,
} from "@t3tools/client-runtime/saved-views";

import { persistClientSettingsUpdate, useClientSettings } from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "./ui/menu";
import { toastManager } from "./ui/toast";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { textDirection } from "../textDirection";

export interface SavedView<Preferences> {
  readonly id: string;
  readonly name: string;
  readonly preferences: Preferences;
}

/**
 * What one list (pull requests, issues) stores and how it compares its list controls. `Stored`
 * is the schema's decoded shape, which may spell absent fields as `undefined`.
 */
export interface SavedViewsKind<Preferences extends Stored, Stored, Encoded> {
  readonly setting: "pullRequestSavedViews" | "issueSavedViews";
  readonly schema: Schema.Codec<SavedView<Stored>, Encoded>;
  /** Picks whole translated sentences for this list; never inject it into copy. */
  readonly list: "pullRequest" | "issue";
  /** `msg()` text, resolved where it renders. */
  readonly placeholder: string;
  /** `msg()` text or "". */
  readonly suggestedName: (preferences: Preferences) => string;
  /** Drops the parts of the list state that a view does not keep. */
  readonly normalize: (preferences: Stored) => Preferences;
  readonly matches: (view: SavedView<Stored>, preferences: Preferences) => boolean;
}

const hasId = (view: Schema.Json, id: string) =>
  typeof view === "object" && view !== null && "id" in view && view.id === id;

export function SavedViewsMenu<Preferences extends Stored, Stored, Encoded>({
  kind,
  preferences,
  onApply,
}: {
  kind: SavedViewsKind<Preferences, Stored, Encoded>;
  preferences: Preferences;
  onApply: (preferences: Preferences) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const saved = useClientSettings((settings) => settings[kind.setting]);
  // A newer version can save a view this one cannot read. It stays saved without being listed.
  const readView = Schema.decodeUnknownOption(kind.schema);
  const views = saved.flatMap((view) => Option.toArray(readView(view)));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id?: string; name: string } | null>(null);
  const inputId = useId();
  const errorId = useId();
  const { view: selectedView, modified } = savedViewSelection(views, selectedId, (view) =>
    kind.matches(view, preferences),
  );
  if ((selectedView?.id ?? null) !== selectedId) setSelectedId(selectedView?.id ?? null);
  const nameError = editor ? savedViewNameError(editor.name, views, editor.id, messages) : null;
  const savedViewsLabel = gt`${select(
    { list: kind.list },
    {
      pullRequest: "Saved pull request views",
      other: "Saved issue views",
    },
  )}`;

  /** False when saving failed, which the settings report themselves. */
  async function persist(
    update: (current: ReadonlyArray<Schema.Json>) => ReadonlyArray<Schema.Json>,
  ) {
    try {
      await persistClientSettingsUpdate((current) => ({
        ...current,
        [kind.setting]: update(current[kind.setting]),
      }));
      return true;
    } catch {
      return false;
    }
  }

  const replaceView = (id: string, patch: Partial<Record<"name" | "preferences", Schema.Json>>) =>
    persist((current) =>
      current.map((view) =>
        hasId(view, id) ? { ...(view as Schema.JsonObject), ...patch } : view,
      ),
    );
  const currentPreferences = () => ({ ...kind.normalize(preferences) }) as Schema.JsonObject;

  async function saveName() {
    if (!editor || nameError) return;
    const id = editor.id ?? randomUUID();
    const name = editor.name.trim();
    const editingId = editor.id;
    if (editingId && !views.some((view) => view.id === editingId)) {
      setEditor((current) => (current ? { name: current.name } : null));
      toastManager.add({
        type: "error",
        title: gt`This saved view was removed`,
        description: gt`Your name has been kept. Save it as a new view or cancel.`,
      });
      return;
    }
    const savedName = editingId
      ? await replaceView(editingId, { name })
      : await persist((current) => [...current, { id, name, preferences: currentPreferences() }]);
    if (!savedName) return;
    setSelectedId(id);
    setEditor(null);
  }

  return (
    <>
      <Menu>
        <SharedTooltipTrigger
          render={
            <MenuTrigger render={<Button variant="outline" />} aria-label={savedViewsLabel} />
          }
          label={
            selectedView ? (
              <span dir={textDirection(selectedView.name)}>{selectedView.name}</span>
            ) : (
              savedViewsLabel
            )
          }
        >
          <BookmarkIcon aria-hidden className="size-4" />
          <span
            className="max-w-40 truncate"
            dir={selectedView ? textDirection(selectedView.name) : undefined}
          >
            {selectedView?.name ?? gt({ context: "saved filter views menu" })`Views`}
          </span>
          {modified ? <span aria-label={gt`Modified view`}>*</span> : null}
          <ChevronDownIcon aria-hidden className="size-3 shrink-0" />
        </SharedTooltipTrigger>
        <MenuPopup align="start">
          {views.map((view) => (
            <SharedTooltipTrigger
              key={view.id}
              render={
                <MenuItem
                  onClick={() => {
                    setSelectedId(view.id);
                    onApply(kind.normalize(view.preferences));
                  }}
                />
              }
              label={<span dir={textDirection(view.name)}>{view.name}</span>}
              side="right"
            >
              {selectedView?.id === view.id && !modified ? (
                <CheckIcon aria-hidden />
              ) : (
                <BookmarkIcon aria-hidden />
              )}
              <MenuItemLabel dir={textDirection(view.name)}>{view.name}</MenuItemLabel>
            </SharedTooltipTrigger>
          ))}
          {views.length > 0 ? <MenuSeparator /> : null}
          <MenuItem onClick={() => setEditor({ name: messages(kind.suggestedName(preferences)) })}>
            <PlusIcon aria-hidden />
            <T>Save current view…</T>
          </MenuItem>
          {selectedView ? (
            <>
              {modified ? (
                <MenuItem
                  onClick={() =>
                    void replaceView(selectedView.id, { preferences: currentPreferences() })
                  }
                >
                  <T>Update saved view</T>
                </MenuItem>
              ) : null}
              <MenuItem onClick={() => setEditor({ id: selectedView.id, name: selectedView.name })}>
                <T>Rename view…</T>
              </MenuItem>
              <MenuItem
                variant="destructive"
                onClick={async () => {
                  const { id } = selectedView;
                  if (await persist((current) => current.filter((view) => !hasId(view, id))))
                    setSelectedId(null);
                }}
              >
                <T>Delete view</T>
              </MenuItem>
            </>
          ) : null}
        </MenuPopup>
      </Menu>
      <Dialog
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open) setEditor(null);
        }}
      >
        <DialogPopup>
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void saveName();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {editor?.id
                  ? gt`${select(
                      { list: kind.list },
                      {
                        pullRequest: "Rename PR view",
                        other: "Rename issue view",
                      },
                    )}`
                  : gt`${select(
                      { list: kind.list },
                      {
                        pullRequest: "Save PR view",
                        other: "Save issue view",
                      },
                    )}`}
              </DialogTitle>
              <DialogDescription>
                <T>Save your search, filters, and sort order for all your devices.</T>
              </DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="flex flex-col gap-2">
                <Label htmlFor={inputId}>
                  <T>View name</T>
                </Label>
                <Input
                  id={inputId}
                  autoFocus
                  value={editor?.name ?? ""}
                  maxLength={SAVED_VIEW_NAME_MAX_LENGTH}
                  placeholder={messages(kind.placeholder)}
                  aria-invalid={Boolean(editor?.name && nameError)}
                  aria-describedby={nameError && editor?.name ? errorId : undefined}
                  onChange={(event) =>
                    setEditor((current) =>
                      current ? { ...current, name: event.target.value } : null,
                    )
                  }
                />
                {nameError && editor?.name ? (
                  <p id={errorId} className="text-sm text-destructive-foreground">
                    {nameError}
                  </p>
                ) : null}
              </div>
            </DialogPanel>
            <DialogFooter>
              <Button variant="outline" onClick={() => setEditor(null)}>
                <T>Cancel</T>
              </Button>
              <Button type="submit" disabled={nameError !== null}>
                <T>Save</T>
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}
