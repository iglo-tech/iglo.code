import {
  VoiceAudioChoice,
  VoiceAudioGrant,
  type ClientSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { readLocalStorageValue, removeLocalStorageItem } from "../hooks/useLocalStorage";

// Voice choices lived in each browser before they became shared client preferences.
const AUDIO_KEY = "t3code:voice-audio-grant:v1";
const RAW_AUDIO_KEY = "t3code:voice-raw-audio:v1";
const CLEANUP_KEY = "t3code:voice-cleanup-grant:v1";
const savedKey = (id: string) => `${AUDIO_KEY}:saved:${id}` as const;

// A cloud choice waited as `pending` until its key was saved, which set the marker.
const LegacyAudioChoice = Schema.Union([
  VoiceAudioChoice,
  Schema.Struct({ pending: VoiceAudioGrant, previous: VoiceAudioChoice }),
]);

const readAudio = () => readLocalStorageValue(AUDIO_KEY, null, LegacyAudioChoice);

function activeChoice(choice: typeof LegacyAudioChoice.Type): VoiceAudioChoice {
  if (!choice || choice === "off" || !("pending" in choice)) return choice;
  return readLocalStorageValue(savedKey(choice.pending.id), false, Schema.Boolean)
    ? choice.pending
    : choice.previous;
}

/** Only what this browser really chose, so a browser without a choice imports nothing. */
export function readLegacyVoiceChoices(): ClientSettingsPatch {
  const audio = activeChoice(readAudio());
  const rawAudio = readLocalStorageValue(RAW_AUDIO_KEY, null, Schema.NullOr(Schema.Boolean));
  const cleanup = readLocalStorageValue(CLEANUP_KEY, null, Schema.NullOr(Schema.String));
  return {
    ...(audio !== null && { voiceAudioChoice: audio }),
    ...(rawAudio !== null && { voiceRawAudio: rawAudio }),
    ...(cleanup !== null && { voiceCleanupGrant: cleanup }),
  };
}

export function clearLegacyVoiceChoices(): void {
  const choice = readAudio();
  if (choice && choice !== "off" && "pending" in choice)
    removeLocalStorageItem(savedKey(choice.pending.id));
  for (const key of [AUDIO_KEY, RAW_AUDIO_KEY, CLEANUP_KEY] as const) removeLocalStorageItem(key);
}
