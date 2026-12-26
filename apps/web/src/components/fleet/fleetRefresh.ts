import type { HostDoctorResult } from "@t3tools/contracts/hostHealth";

type Read = () => Promise<HostDoctorResult | null>;
type Observation = { doctor: HostDoctorResult; receivedAt: number };

export function fleetRefresh(
  navigation: Pick<PerformanceNavigationTiming, "name" | "type"> | undefined,
) {
  if (navigation?.type !== "reload") return null;
  const url = new URL(navigation.name);
  if (url.pathname !== "/fleet" && url.pathname !== "/fleet/") return null;
  const selected = url.searchParams.get("host");
  const started = new Map<string, Promise<Observation | null>>();
  const queued = new Set<() => void>();
  let running = 0;
  let closed = false;
  // Allow the initial links and permissions to hydrate, without enrolling later connections.
  const admissionDeadline = performance.now() + 30_000;

  function drain() {
    for (const run of queued) {
      if (running >= 3) break;
      queued.delete(run);
      run();
    }
  }

  return {
    discard(id: string) {
      if (started.has(id)) started.set(id, Promise.resolve(null));
    },
    close() {
      closed = true;
      queued.clear();
    },
    subscribe(id: string, read: Read, receive: (result: Observation | null) => void) {
      if (selected !== null && selected !== id) return;
      let active = true;
      const run = () => {
        let task = started.get(id);
        if (!task) {
          if (closed) return;
          running++;
          task = read()
            .then(
              (doctor) => (doctor ? { doctor, receivedAt: Date.now() } : null),
              () => null,
            )
            .finally(() => {
              running--;
              drain();
            });
          started.set(id, task);
        }
        void task.then((value) => {
          if (active) receive(value);
        });
      };
      if (started.has(id)) run();
      else if (!closed && performance.now() < admissionDeadline) {
        queued.add(run);
        drain();
      }
      return () => {
        active = false;
        queued.delete(run);
      };
    },
  };
}

export function currentProblems(report: HostDoctorResult) {
  if (report.state !== "ready") return [];
  return report.checks.filter((check) => {
    if (check.status === "ok" || check.id === "memory.oom") return false;
    if (check.id === "systemd.system" || check.id === "systemd.user") {
      const metrics = Object.fromEntries(
        check.metrics.map((metric) => [metric.name, metric.value]),
      );
      // A transient job scope can stay failed long after the job is gone.
      if (metrics.failedOther === 0 && (metrics.failedScopes ?? 0) > 0 && !metrics.unreadable)
        return false;
    }
    return true;
  });
}
