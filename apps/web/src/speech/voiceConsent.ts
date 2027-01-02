import type {
  VoiceAudioChoice,
  VoiceAudioDestination,
  VoiceTranscriptionDestination,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../hooks/useLocalStorage";
import {
  getClientSettings,
  updateClientSettings,
  useClientSettings,
  useSharedPreferencesReady,
} from "../hooks/useSettings";
import { randomUUID } from "../lib/utils";

const RAW_AUDIO_HINT_KEY = "t3code:voice-raw-audio-hint:v1";

/** Unset and false both dictate. Only unset still needs the first-use hint. */
export function useRawAudioChoice() {
  const ready = useSharedPreferencesReady();
  const choice = useClientSettings((settings) => settings.voiceRawAudio);
  return ready ? choice : null;
}
export function readRawAudioChoice() {
  return getClientSettings().voiceRawAudio;
}
export function chooseRawAudio(enabled: boolean) {
  void updateClientSettings({ voiceRawAudio: enabled });
}
/** Seeing the hint is not a choice, so it stays in this browser instead of the shared setting. */
export function useRawAudioHintSeen() {
  return useLocalStorage(RAW_AUDIO_HINT_KEY, false, Schema.Boolean);
}

export function useAudioChoice() {
  return useClientSettings((settings) => settings.voiceAudioChoice);
}

/** Applies on every client that shares these settings. Null switches voice input off. */
export function chooseAudioDestination(destination: VoiceAudioDestination | null) {
  const choice: VoiceAudioChoice = destination ? { id: randomUUID(), destination } : "off";
  void updateClientSettings({ voiceAudioChoice: choice });
}

/** Call the result once the key is saved. A late save never replaces a newer choice. */
export function pendingCloudAudioChoice(
  destination: Extract<VoiceTranscriptionDestination, { kind: "cloud" }>,
) {
  const before = getClientSettings().voiceAudioChoice;
  return () => {
    if (Equal.equals(getClientSettings().voiceAudioChoice, before))
      chooseAudioDestination(destination);
  };
}

// Bind this recording to this act of consent, even if the user later reselects the same destination.
export function bindAudioGrant(id: string) {
  const current = () => getClientSettings().voiceAudioChoice;
  const bound = current();
  if (bound === null || bound === "off" || bound.id !== id) return () => false;
  return () => Equal.equals(current(), bound);
}

export function useCleanupGrant() {
  return useClientSettings((settings) => settings.voiceCleanupGrant);
}
export function readCleanupGrant() {
  return getClientSettings().voiceCleanupGrant;
}
export function chooseTranscriptCleanup(enabled: boolean) {
  void updateClientSettings({ voiceCleanupGrant: enabled ? randomUUID() : null });
}
