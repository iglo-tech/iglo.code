# Usage data and diagnostics

**iglo.code sends no product usage events by default.** Nothing leaves your machine unless you set `IGLO_CODE_POSTHOG_HOST` to a PostHog-compatible endpoint you run (and `IGLO_CODE_POSTHOG_KEY` if it needs a project key) in the server's environment before starting it.

## Choose a level

With an endpoint set, choose a level in **Settings → General → Privacy & telemetry**. Without one it shows **Off** and cannot be changed. Usage events exclude prompts, replies, file contents and provider account identifiers. They carry hashed random identifiers for the installation and each connected device.

- **Minimal** (default) sends individual events with device and app details, provider, catalog model, permissions, outcomes, timings and token counts. Custom model names become labels.
- **Full** adds custom model names, changed setting names, tool counts, performance and automatic error reports. **Assume a custom name can identify your company or deployment.**
- **Off** stops usage events and error reports. Queued events are dropped.

Lowering the level applies to every connected server you can change. Raising a server from Off asks first. Check offline or read-only servers directly.

## Environment variables and managed policies

For the background service put variables in [`service.env`](./background-service.md#configure-the-service-environment) and run `iglo.code service restart`. Removing `IGLO_CODE_POSTHOG_HOST` also stops all events.

Precedence, highest first:

1. [Managed policy](./managed-policy.md#other-capabilities) disabling telemetry
2. `DO_NOT_TRACK=1`
3. `IGLO_CODE_TELEMETRY_ENABLED=false`
4. `IGLO_CODE_TELEMETRY_TIER` (`off`, `minimal` or `full`, invalid values mean Off)
5. `IGLO_CODE_TELEMETRY_ENABLED=true` (can override saved Off)
6. CI detection (Off), then saved choice

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from iglo.code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`IGLO_CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `IGLO_CODE_OTLP_HEADERS` / `IGLO_CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `IGLO_CODE_OTLP_*_URL` plus `IGLO_CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
