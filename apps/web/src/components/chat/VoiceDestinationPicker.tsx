import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentSpeechStatus } from "@t3tools/contracts/speech";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { MonitorIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { probeSpeechStatus } from "../../speech/useEnvironmentSpeechInput";
import { useEnvironments } from "../../state/environments";
import { readPreparedConnection, useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { WizardFooter, WizardHeader, WizardPanel } from "../ui/wizard";

// One slow machine must not hold back the others. It stays selectable without a readiness note.
const STATUS_WAIT_MS = 3_000;

type Choice = {
  readonly environmentId: EnvironmentId;
  readonly status: EnvironmentSpeechStatus | null;
};

const rank = ({ status }: Choice) =>
  status === null ? 2 : !status.supported ? 3 : status.state === "missing-model" ? 1 : 0;

async function readChoice(environmentId: EnvironmentId): Promise<Choice> {
  const prepared = readPreparedConnection(environmentId);
  if (!prepared) return { environmentId, status: null };
  const status = await Promise.race([
    probeSpeechStatus(prepared, true).catch(() => null),
    new Promise<null>((resolve) => window.setTimeout(() => resolve(null), STATUS_WAIT_MS)),
  ]);
  return { environmentId, status };
}

/**
 * The first mic press, while nothing is chosen on any client, asks here which machine transcribes.
 * Only a tap on a machine is consent; until then the machines report their model status and
 * receive no audio.
 */
export function VoiceDestinationPicker(props: {
  onChoose(environmentId: EnvironmentId): void;
  onClose(): void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { environments } = useEnvironments();
  const allowed = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const available = new Map(
    environments
      .filter(
        ({ environmentId, connection, serverConfig }) =>
          connection.phase === "connected" &&
          serverConfig?.environment.capabilities.voiceTranscription === true &&
          allowed.has(environmentId),
      )
      .map((environment) => [environment.environmentId, environment]),
  );
  const [choices, setChoices] = useState<readonly Choice[]>([]);
  const unread = [...available.keys()]
    .filter((id) => !choices.some((choice) => choice.environmentId === id))
    .join("\n");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks each connected machine whether its speech model is ready
  useEffect(() => {
    if (unread === "") return;
    let disposed = false;
    void Promise.all((unread.split("\n") as EnvironmentId[]).map(readChoice)).then((read) => {
      if (disposed) return;
      // Later arrivals go last: a row that moved under a finger would send audio to the wrong machine.
      setChoices((shown) => [...shown, ...read.toSorted((a, b) => rank(a) - rank(b))]);
    });
    return () => {
      disposed = true;
    };
  }, [unread]);

  const describe = ({ environmentId, status }: Choice) => {
    if (!available.has(environmentId)) return gt`Not connected`;
    if (status === null) return null;
    if (!status.supported) return gt`Voice input is not available`;
    return status.state === "missing-model" ? gt`Needs a model download` : status.model;
  };

  return (
    <>
      <WizardHeader
        title={gt`Where should your speech be transcribed?`}
        description={gt`Audio goes only to the machine you pick. All your devices use this choice.`}
      />
      <WizardPanel>
        <div className="flex flex-col gap-2">
          {choices.map((choice) => {
            const environment = environments.find(
              (candidate) => candidate.environmentId === choice.environmentId,
            );
            if (!environment) return null;
            const detail = describe(choice);
            return (
              <Button
                key={choice.environmentId}
                variant="outline"
                size="multiline"
                disabled={
                  !available.has(choice.environmentId) || choice.status?.supported === false
                }
                onClick={() => props.onChoose(choice.environmentId)}
              >
                <MonitorIcon aria-hidden />
                <span className="min-w-0 flex-1 text-start">
                  <span className="block truncate">{environment.label}</span>
                  {detail ? (
                    <span className="block truncate text-xs font-normal text-muted-foreground">
                      {detail}
                    </span>
                  ) : null}
                </span>
              </Button>
            );
          })}
          {unread !== "" ? (
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner aria-hidden size="sm" />
              <T>Checking your machines…</T>
            </p>
          ) : choices.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              <T>
                No connected machine can transcribe speech. See Voice settings for other options.
              </T>
            </p>
          ) : null}
        </div>
      </WizardPanel>
      <WizardFooter>
        <Button
          variant="ghost"
          onClick={() => {
            props.onClose();
            void navigate({ to: "/settings/voice", hash: "voice-transcription-destination" });
          }}
        >
          <T>Voice settings</T>
        </Button>
      </WizardFooter>
    </>
  );
}
