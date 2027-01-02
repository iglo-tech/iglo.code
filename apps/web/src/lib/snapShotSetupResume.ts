import { browserLocalStorage } from "~/browserStorage";

const STORAGE_KEY = "t3code:snap-shot-setup-resume:v1";
let startupChecked = false;

export function readSnapShotSetupResume(): { wasEnabled: boolean } | null {
  try {
    const value = browserLocalStorage().getItem(STORAGE_KEY);
    if (value === "enabled" || value === "disabled") return { wasEnabled: value === "enabled" };
  } catch {}
  return null;
}

export function saveSnapShotSetupResume(wasEnabled: boolean): void {
  try {
    browserLocalStorage().setItem(STORAGE_KEY, wasEnabled ? "enabled" : "disabled");
  } catch {}
}

export function clearSnapShotSetupResume(): void {
  try {
    browserLocalStorage().removeItem(STORAGE_KEY);
  } catch {}
}

// Check once per startup so opening System Settings cannot redirect later navigation.
export function shouldResumeSnapShotSetupOnStartup(): boolean {
  if (startupChecked) return false;
  startupChecked = true;
  return readSnapShotSetupResume() !== null;
}
