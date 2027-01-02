import { browserLocalStorage } from "~/browserStorage";

/** Chromium only, so TypeScript's DOM types leave it out. */
interface BeforeInstallPromptEvent extends Event {
  readonly prompt: () => Promise<unknown>;
}

const ANSWERED_KEY = "iglo-code:install-prompt-answered";

let installEvent: BeforeInstallPromptEvent | null = null;
let answered: boolean | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function setInstallEvent(event: BeforeInstallPromptEvent | null) {
  installEvent = event;
  notify();
}

/** Called from the page entry: Chromium can send its only event before the app has mounted. */
export function captureInstallPrompt() {
  window.addEventListener("beforeinstallprompt", (event) => {
    // `InstallAppPrompt` and Settings offer the installation instead of the browser.
    event.preventDefault();
    setInstallEvent(event as BeforeInstallPromptEvent);
  });
  window.addEventListener("appinstalled", () => setInstallEvent(null));
}

export function subscribeInstallApp(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const canPromptInstall = () => installEvent !== null;

export function isInstallPromptAnswered(): boolean {
  if (answered === undefined) {
    try {
      answered = browserLocalStorage().getItem(ANSWERED_KEY) !== null;
    } catch {
      answered = false;
    }
  }
  return answered;
}

export function answerInstallPrompt() {
  answered = true;
  try {
    browserLocalStorage().setItem(ANSWERED_KEY, "1");
  } catch {
    // Blocked storage only means the popup can return on the next visit.
  }
  notify();
}

/** Opens the browser's own dialog, so it must run inside the click. */
export function installApp() {
  const event = installEvent;
  if (!event) return;
  // The browser accepts one prompt() per event, and dismissing its dialog counts as "Not now".
  setInstallEvent(null);
  answerInstallPrompt();
  void event.prompt();
}
