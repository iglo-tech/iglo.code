import { randomUUID } from "../../lib/utils";
import type { BotRecord } from "@t3tools/contracts/bots";
import { useGT } from "gt-react";
import { useId, useState } from "react";
import type { BotCommands } from "../../state/bots";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogPanel,
  DialogHeader,
  DialogFooter,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { useSidebarProjectGroups } from "../../hooks/useSidebarProjectGroups";
import { Select, SelectItem, SelectPopup, SelectTrigger } from "../ui/select";
import { BotMachinePicker, BotModelPicker } from "./BotPickers";
import { deriveBotSlug, projectRepoFor } from "./botConfig.logic";
import { matchBotProjectKey } from "./sidebarBots.logic";

export function BotConfigDialog({
  bot,
  commands,
  bots,
  close,
}: {
  bot: BotRecord | null;
  commands: BotCommands;
  bots: readonly BotRecord[];
  close: (saved?: BotRecord) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const [busy, setBusy] = useState(false);
  const groups = useSidebarProjectGroups();
  const [projectRepo, setRepo] = useState(bot?.projectRepo ?? null);
  const [machine, setMachine] = useState(bot?.defaultEnvironmentId ?? null);
  const [worker, setWorker] = useState(bot?.models?.worker ?? null);
  const [router, setRouter] = useState(bot?.models?.router ?? null);
  const [invalid, setInvalid] = useState(false);
  const key =
    bot && projectRepo === bot.projectRepo
      ? matchBotProjectKey(bot, groups)
      : groups.find((g) => projectRepoFor(g) === projectRepo)?.projectKey;
  const save = async (data: FormData) => {
    const field = (key: string) => String(data.get(key) ?? "").trim();
    const name = field("name");
    if (bot && !name) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setBusy(true);
    const suffix = randomUUID().slice(0, 8);
    const derived = deriveBotSlug(name, suffix);
    const slug =
      bot?.slug ??
      (bots.some((b) => b.slug === derived) ? derived.slice(0, 54) + "-" + suffix : derived);
    const result = await commands.upsert({
      ...(bot ? { id: bot.id } : {}),
      name: name || "New bot",
      slug,
      brief: field("brief"),
      memoryPath: field("memoryPath") || null,
      projectRepo,
      defaultEnvironmentId: machine,
      models:
        worker || router ? { ...(worker ? { worker } : {}), ...(router ? { router } : {}) } : null,
    });
    setBusy(false);
    if (result) close(result.bot);
  };
  const archive = async () => {
    if (!bot) return;
    setBusy(true);
    const result = await commands.archive({ id: bot.id, archived: !bot.archived });
    setBusy(false);
    if (result) close(result.bot);
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{bot ? gt`Bot settings` : gt`New bot`}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(e) => {
              e.preventDefault();
              void save(new FormData(e.currentTarget));
            }}
          >
            <fieldset disabled={busy} className="space-y-3 text-sm">
              <label className="grid gap-1">
                {gt`Name`}
                <Input
                  name="name"
                  defaultValue={bot?.name ?? ""}
                  required={!!bot}
                  placeholder={bot ? "" : gt`Auto-named from first message`}
                />
              </label>
              {invalid && <p role="alert" className="text-xs text-destructive">{gt`Bot name`}</p>}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid min-w-0 gap-1">
                  {gt`Project`}
                  <Select
                    value={key ?? (projectRepo ? "custom" : "")}
                    onValueChange={(value) => {
                      const group = groups.find((g) => g.projectKey === value);
                      setRepo(group ? projectRepoFor(group) : null);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Project`}>
                      <span className="truncate">
                        {groups.find((g) => g.projectKey === key)?.displayName ??
                          (projectRepo ? gt`Custom` : gt`No project`)}
                      </span>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="">{gt`No project`}</SelectItem>
                      {groups.map((g) => (
                        <SelectItem key={g.projectKey} value={g.projectKey}>
                          {g.displayName}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                <div className="grid min-w-0 gap-1">
                  {gt`Machine`}
                  <BotMachinePicker value={machine} onChange={setMachine} />
                </div>
              </div>
              {(["worker", "router"] as const).map((role) => {
                const value = role === "worker" ? worker : router;
                const update = role === "worker" ? setWorker : setRouter;
                return (
                  <div key={role} className="flex flex-wrap items-center gap-1">
                    <span className="me-auto">
                      {role === "worker" ? gt`Primary model` : gt`Router model`}
                    </span>
                    <BotModelPicker role={role} machine={machine} value={value} onChange={update} />
                    {value && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => update(null)}
                      >{gt`Reset`}</Button>
                    )}
                  </div>
                );
              })}
              <label className="grid gap-1">
                {gt`Brief`}
                <Textarea rows={5} name="brief" defaultValue={bot?.brief ?? ""} />
              </label>
              <details>
                <summary className="cursor-pointer text-muted-foreground">{gt`Advanced`}</summary>
                <label className="mt-2 grid gap-1">
                  {gt`Memory path`}
                  <Input name="memoryPath" defaultValue={bot?.memoryPath ?? ""} />
                </label>
              </details>
            </fieldset>
          </form>
        </DialogPanel>
        <DialogFooter>
          {bot && (
            <Button variant="outline" disabled={busy} onClick={() => void archive()}>
              {bot.archived ? gt`Unarchive` : gt`Archive`}
            </Button>
          )}
          <Button disabled={busy} type="submit" form={formId}>{gt`Save`}</Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
