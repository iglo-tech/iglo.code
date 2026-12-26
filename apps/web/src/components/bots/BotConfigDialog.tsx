import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotRecord } from "@t3tools/contracts/bots";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Schema from "effect/Schema";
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

const validInstance = Schema.is(ProviderInstanceId),
  validEnv = Schema.is(EnvironmentId);
export function BotConfigDialog({
  bot,
  commands,
  close,
}: {
  bot: BotRecord | null;
  commands: BotCommands;
  close: (saved?: BotRecord) => void;
}) {
  const gt = useGT();
  const formId = useId();
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const save = async (data: FormData) => {
    const field = (name: string) => String(data.get(name) ?? "").trim();
    const readModel = (role: "router" | "worker") => {
      const instanceId = field(role + "Instance"),
        model = field(role);
      if (!instanceId && !model) return null;
      if (!validInstance(instanceId) || !model) return false;
      const old = bot?.models?.[role];
      return old?.instanceId === instanceId && old.model === model ? old : { instanceId, model };
    };
    const worker = readModel("worker"),
      router = readModel("router");
    const env = field("defaultEnvironmentId");
    if (worker === false || router === false || (env !== "" && !validEnv(env)) || !field("name")) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setBusy(true);
    const result = await commands.upsert({
      ...(bot ? { id: bot.id } : {}),
      name: field("name"),
      slug: field("slug"),
      brief: field("brief"),
      memoryPath: field("memoryPath") || null,
      projectRepo: field("projectRepo") || null,
      defaultEnvironmentId: env || null,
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
              {(
                [
                  ["name", gt`Name`],
                  ["slug", gt`Slug`],
                  ["projectRepo", gt`Project repository`],
                  ["defaultEnvironmentId", gt`Default environment ID`],
                  ["memoryPath", gt`Memory path`],
                ] as const
              ).map(([field, label]) => (
                <label key={field} className="grid gap-1">
                  {label}
                  <Input
                    name={field}
                    defaultValue={bot?.[field] ?? ""}
                    required={field === "name" || field === "slug"}
                    pattern={field === "slug" ? "[a-z0-9][a-z0-9\\-]{0,62}" : undefined}
                  />
                </label>
              ))}
              <label className="grid gap-1">
                {gt`Brief`}
                <Textarea name="brief" defaultValue={bot?.brief ?? ""} />
              </label>
              <details open={!!bot?.models || invalid}>
                <summary className="cursor-pointer">{gt`Model overrides`}</summary>
                {(["worker", "router"] as const).map((role) => (
                  <fieldset key={role} className="mt-3 grid grid-cols-2 gap-2">
                    <legend>{role === "worker" ? gt`Primary model` : gt`Router model`}</legend>
                    <Input
                      name={role + "Instance"}
                      placeholder={gt`Provider instance ID`}
                      defaultValue={bot?.models?.[role]?.instanceId ?? ""}
                    />
                    <Input
                      name={role}
                      placeholder={gt`Model`}
                      defaultValue={bot?.models?.[role]?.model ?? ""}
                    />
                  </fieldset>
                ))}
              </details>
              {invalid && (
                <p
                  role="alert"
                  className="text-xs text-destructive"
                >{gt`Check the name, environment ID and model pairs.`}</p>
              )}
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
