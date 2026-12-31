# Observability

## Local traces and event-loop stalls

Choose the server's state directory first. Local traces are always on. Stdout is ephemeral
except for SSH launches (`~/.iglo.code/ssh-launch/<state>/server.log`).

| Server                      | State directory                               |
| --------------------------- | --------------------------------------------- |
| Linked worktree             | `$PWD/.iglo.code/userdata` from the repo root |
| Plain dev                   | `$HOME/.iglo.code/dev`                        |
| Production or explicit home | `<home>/userdata`                             |

To summarize a linked worktree offline, even if the server is stalled, run

```sh
IGLO_CODE_TRACE_FILE="$PWD/.iglo.code/userdata/logs/server.trace.ndjson" iglo.code trace summary --since 30m --limit 40
```

- Stalls over two seconds produce `server.eventLoop.stall` spans and `event-loop-stalls.ndjson`
  beside the trace. For SQLite, check `db.connection` and subtract `db.lock_wait_ms` (queue time).
- At Info or above with timing enabled, local traces and Diagnostics sample about 1/256 of
  successful, event-free routine spans under 10 ms. This biases counts and averages for SQLite,
  routine workflow spans and `routineSpan` operations. Use `IGLO_CODE_TRACE_MIN_LEVEL=Debug` for full
  traces. OTLP is unaffected.
- Metrics stay in-process without export. Active-span logs become span events unless
  `IGLO_CODE_OTLP_LOGS_URL` exports them directly.
- Bun reports stub utilization counters, so the [stall monitor](../../apps/server/src/observability/EventLoopMonitor.ts)
  uses histogram lateness and accounts for macOS sleep ([Bun runtime](../internals/bun-runtime.md)).

## Local OTLP stack (Grafana LGTM)

```sh
docker run --name lgtm -p 3000:3000 -p 4317:4317 -p 4318:4318 --rm -ti grafana/otel-lgtm
```

Open `http://localhost:3000` (`admin`/`admin`), export OTLP URLs in the shell, and restart the server from that same shell:

```sh
export IGLO_CODE_OTLP_TRACES_URL=http://localhost:4318/v1/traces
export IGLO_CODE_OTLP_METRICS_URL=http://localhost:4318/v1/metrics
export IGLO_CODE_OTLP_LOGS_URL=http://localhost:4318/v1/logs
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=development
vp run dev
```

The background service does not read your shell. Put the same variables in `~/.iglo.code/service.env`
and run `iglo.code service restart`.

[Endpoint precedence](../user/telemetry.md#export-diagnostics-to-your-own-opentelemetry-receiver)
matters when mixing exporters. `IGLO_CODE_OTLP_*` URLs take priority and use `IGLO_CODE_OTLP_HEADERS`. Standard endpoints
use OTEL headers. Distinguish installs with `OTEL_RESOURCE_ATTRIBUTES`. Service names are fixed
(`iglo-code-server` and `iglo-code-web`, namespace `iglo-code`). App-specific attributes keep upstream's `t3code.` prefix.
`IGLO_CODE_OTEL_SDK_DISABLED=true` stops exports while local traces continue.

The `relay` source and `duplicate` outcome of `t3_webhook_deliveries_total` belong to
[T3 Connect](../internals/06_t3-connect.md), which this fork disables.

## Heap snapshots

On macOS or Linux, choose the state directory above. For a linked worktree, verify the process
before sending anything. Never signal the service launcher. A process without the handler exits on
`SIGUSR2`, and a crash can leave a stale PID in the file.

```sh
state="$PWD/.iglo.code/userdata"
pid="$(jq -er '.pid' "$state/server-runtime.json")" && ps -p "$pid" -o command=
```

Only after confirming the target server, run `kill -USR2 "$pid"` **once**. This can pause it for
over a minute and needs roughly one heap's worth of free RAM. Avoid swapping hosts.

Open `$state/logs/server-<pid>-<timestamp>.heapsnapshot` in Chrome DevTools Memory. It is a
V8-format snapshot of Bun's JavaScriptCore heap and contains
tokens, secrets and thread content. Never share publicly. Delete it when finished.
