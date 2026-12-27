import { useSyncExternalStore } from "react";
import * as Schema from "effect/Schema";
import {
  readLocalStorageValue,
  useLocalStorage,
  useUnsavedLocalStorageValue,
  writeLocalStorageValue,
} from "../../hooks/useLocalStorage";
import { changeDraft, Draft, emptyDraft, type Change } from "./botCards.logic";

const stored = Schema.NullOr(Draft);
// A request can outlive the dashboard that started it.
const requests = new Map<string, "sending" | "answered">();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function notify() {
  for (const listener of listeners) listener();
}

export function useBotDraft(
  scope: string | null,
  botId?: string,
  cardId?: string,
  onSent?: () => void,
) {
  const key = "iglo:bot-draft:v1:" + JSON.stringify([scope, botId, cardId]);
  const [value] = useLocalStorage(key, null, stored);
  const unsaved = useUnsavedLocalStorageValue(key);
  const status = useSyncExternalStore(subscribe, () => requests.get(key));
  const change = (input: Change) => {
    if (!scope || !botId || requests.has(key)) return;
    writeLocalStorageValue(
      key,
      (current) => {
        const next = changeDraft(current ?? emptyDraft, input);
        return next.freeText ||
          next.notes.length ||
          next.selectedOptionIds.length ||
          next.forceNewThread
          ? next
          : null;
      },
      null,
      stored,
      { keepRejected: true },
    );
  };
  const submit = <T>(send: (draft: Draft) => Promise<T | null>) =>
    scope && botId ? submitDraft(key, value, cardId, send, onSent) : Promise.resolve(null);
  return {
    key,
    unsaved,
    draft: value ?? emptyDraft,
    change,
    sending: status === "sending",
    answered: status === "answered",
    submit,
  };
}

async function submitDraft<T>(
  key: string,
  value: Draft | null,
  cardId: string | undefined,
  send: (draft: Draft) => Promise<T | null>,
  onSent?: () => void,
) {
  const read = () => readLocalStorageValue(key, null, stored);
  if (requests.has(key)) return null;
  const snapshot = read();
  if (JSON.stringify(value) !== JSON.stringify(snapshot)) return null;
  requests.set(key, "sending");
  notify();
  try {
    const result = await send(snapshot ?? emptyDraft);
    if (result && cardId) requests.set(key, "answered");
    if (result && JSON.stringify(read()) === JSON.stringify(snapshot)) {
      writeLocalStorageValue(key, null, null, stored);
      onSent?.();
    }
    return result;
  } finally {
    if (requests.get(key) === "sending") requests.delete(key);
    notify();
  }
}
