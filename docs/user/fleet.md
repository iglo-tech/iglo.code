# Fleet

**Fleet** shows the health of this machine and every other machine you reach from it, without
signing in to each one. Open it from the sidebar or the command palette.

## What it shows

Each machine gets a card with CPU, memory, disk, network, load, uptime, and its hottest sensor.
It also shows how many agents are working on the machine right now, across all its projects and
including subagents, and how many jobs in its queue are working or waiting. Agents that wait for
you, a usage limit or another agent are not counted. The queue has no maximum length.
Select a card for its details: host information, current values, every mounted disk, sensors
grouped by chip, and charts of the last hour, day, week, or month.

Machines appear in two ways:

- **Connected environments** stream their health live.
- **Linked environments** that this browser is not
  connected to are read through the machine that holds the link, and refresh every 10 seconds.

A machine needs a server version that includes Fleet, and your connection needs diagnostics access
to it.

## History

Each server samples its own machine every 10 seconds, whether or not anyone has Fleet open, and
keeps the history in `host-metrics.sqlite` in its data folder. It keeps raw samples for two hours,
one-minute averages for 7 days, and 15-minute averages for 30 days, so the file stays small. Gaps
in a chart mean samples were missing. If a sample is 30 seconds old, Fleet marks it stale and
hides the current readings until a fresh sample arrives.

## Checking a machine

Fleet checks for problems as new samples arrive. Healthy machines show their usual readings
without a status message. A connection error means Fleet cannot reach the machine. A stale
sample means Fleet has stopped receiving fresh readings.

Use your browser’s **Refresh** on a machine’s page for a deeper read-only check. Refreshing
the Fleet overview checks each available machine you can read. Fleet reads recent Linux
kernel kills and scheduled service restarts where permitted and runs the optional doctor
where configured. Only problems appear. Refresh again to verify a fix. Diagnostic results
expire after five minutes. Changing the chart range or reconnecting does not repeat the check.

Each server keeps up to 50 incidents for 30 days for diagnosis. A job can hit its cgroup
limit while the machine still has free memory. Past kills and interruptions are not current
alerts. A system log alone cannot identify the thread or tell whether a limit was intentional.

To enable doctor, set `IGLO_CODE_DOCTOR_ROOT` to the absolute path of a trusted iglo.os checkout
and `IGLO_CODE_DOCTOR_BUN` to the absolute path of Bun in the server's environment. Anyone with
diagnostics access, including through a link, can then request the read-only
`bun src/cli.ts doctor --json` check as the server user. Keep both paths under trusted control.
Live metrics work without either setting.

## Sensors and warnings

On Linux, Fleet lists every temperature, fan, and PWM reading the kernel's hardware monitoring
drivers expose under `/sys/class/hwmon`, such as `k10temp`, `coretemp`, `nvme`, `amdgpu`, or a
motherboard's Super I/O chip. On macOS it shows the hottest sensor of each part of the chip (CPU
cores, GPU, SSD, and so on) and each fan's speed. Neither needs root access. A machine without
sensors, like most cloud VMs, shows no sensor section.

A card turns yellow or red when memory or a disk is nearly full, a temperature passes its driver's
limit (or 80 °C / 90 °C when the driver gives none, 95 °C / 105 °C on a Mac), or a fan stops. A pump or CPU fan at 0 RPM is
critical at once; other Linux fans only warn after they were seen spinning, since unused fan headers
read 0. Mac fans stop on their own when the machine is cool, so they never warn.

## Fan and pump control

Fleet only reads sensors and never changes fan or pump speeds, so restarting or updating iglo.code
cannot leave a cooler stuck. If [CoolerControl](https://gitlab.com/coolercontrol/coolercontrol)
runs on a Linux machine, Fleet lists the devices it manages; keep adjusting curves in CoolerControl.
