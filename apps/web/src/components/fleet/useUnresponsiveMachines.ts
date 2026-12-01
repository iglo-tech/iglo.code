import { useAtomValue } from "@effect/atom-react";
import { useEffect, useState } from "react";

import { environmentThreadShells } from "../../state/threads";
import { unresponsiveMachinesKey } from "./unresponsiveMachines";

/** Restarts and network blips reconnect well within this, so they never raise the alarm. */
const GRACE_MS = 2 * 60_000;

/** Whether a machine with working threads has stayed unreachable past the grace period. */
export function useUnresponsiveMachineAlert(): boolean {
  const key = useAtomValue(environmentThreadShells.threadShellsAtom, unresponsiveMachinesKey);
  const [settled, setSettled] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- times the grace period; recovery clears at once
  useEffect(() => {
    const timer = setTimeout(() => setSettled(key), key === "" ? 0 : GRACE_MS);
    return () => clearTimeout(timer);
  }, [key]);
  if (key === "" || settled === "") return false;
  const current = new Set(key.split(" "));
  return settled.split(" ").some((machine) => current.has(machine));
}
