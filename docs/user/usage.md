# Usage and limits

Open **Usage** from the sidebar or with `mod+u`.

## Understand your usage

iglo.code reads local history, and for some providers sign-in data, for every agent you have turned on; no prompt asks first. Turn off **Show in Usage** for an agent in **Settings → Providers** to stop. This also hides limits that need its sign-in. Costs estimate API prices and can differ from your bill.

Custom homes follow the account's setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `COPILOT_HOME` or `VIBE_HOME`. Mistral Vibe history appears when you configure a Vibe agent, with each session counted on the day of its last update. In a container, persist the iglo.code home, which holds `usage-host-id`, to keep the machine's usage identity.

Scanned history defaults to 92 days. Set `usageHistoryRetentionDays` in `userdata/settings.json` to a number of days or `"unlimited"`. Views cover up to 90 days.

## Read usage from the CLI

Run these commands on the machine hosting your iglo.code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/iglo.code-home` or `IGLO_CODE_HOME` to select another local server.

```sh
iglo.code usage limits
iglo.code usage tokens
iglo.code usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices.

## Measure usage per thread

Ask an agent how much a thread or project costs in tokens. It reads the numbers with the `thread_usage` tool. A thread report lists each turn's input, cached input and output tokens and how full the context was. A project report ranks threads by activity, context size, total tokens or context growth, and takes longer on a large project.

**Context growth** divides the median context of the last 5 turns by that of turns 3 to 7. It needs 8 finished turns that reported their context. From 20 turns on, at most 1.2 meets the target.

Delegated tasks have their own threads. Values a provider doesn't report stay empty: Pi has no per-turn token totals, and ACP agents have context size only when they send it.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<iglo.code home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity counts an account once across machines when it reports the email, and once per environment otherwise. Its limits need 1.5.22+. It hides Claude and GPT limits until you use some of them. To always see them, turn on **Other models** in the **…** menu next to Antigravity. Grok Build reports limits only with the default API endpoint or an explicit `CURSOR_AUTH_TOKEN`. External OpenCode servers can't report limits. **Use reset** spends banked Codex or Claude reset credits where supported. Dimmed cards say since when a reading is stale.

Models whose limit is exhausted for longer than the grace window (60 minutes in **Settings → Threads → Usage limits**) are hidden from agents, blocked for new agent runs and marked **Limit reached** in the model picker until quota returns. To keep limits in view, turn on **Usage limits** in **Settings → Appearance → Thread details**.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
