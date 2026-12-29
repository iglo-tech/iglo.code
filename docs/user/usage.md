# Usage and limits

Open **Usage** from the sidebar or the command palette, or press `mod+u` when the
terminal is not focused. Usage opens as a page in the main view. Press `mod+u` again, use your
browser's back button, or pick a thread or project to leave it. Customize **Usage: Toggle** in
**Settings → Keybindings**.

## Understand your usage

**Usage** combines Codex, Claude Code, Grok Build, OpenCode, Antigravity, GitHub Copilot, Pi, Muse Code, and Mistral Vibe
history from your connected environments. It shows token use, cache savings, model breakdowns, and estimated API-equivalent
cost, split by token type and by speed. These estimates are not your subscription bill.
**Premium** is what Fast and Ultrafast requests cost above standard rates. Cost that cannot be
split, such as a provider-reported cost for a model without public rates, shows as **Other**.
Select a model under **Breakdown** to see its trend, cache hit rate, and cost per million tokens.

Cache savings compare the price of cached input with the full input price. A provider can report
the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A
partial amount covers only the cached input with known rates.

iglo.code reads an agent's local history for every agent you have turned on. To stop
reading one agent, switch off **Show in Usage** for it in **Settings → Providers**; no
prompt asks first. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and
matching Claude limits to your account read the agent's sign-in too, so turning the
switch off also hides them.

Totals depend on the history available on each server. Usage history from the retired Grok Build
ACP integration stays visible for instances previously granted usage access.
Text generation (thread titles, commit messages, PR text, branch names and review guides) is not in
the totals for Codex or Claude Code 2.0.63 and newer, because those runs save no session history.

The server keeps scanned usage history for 92 days by default. Claude Code deletes its own
transcripts after 30 days, so for older Claude usage this history is the only record left. To keep
it longer, set `usageHistoryRetentionDays` in `<iglo.code home>/userdata/settings.json` to a number of days
such as `365`, or to `"unlimited"`. Usage views still show at most 90 days. Lowering the value
prunes older history on the next refresh, and raising it again does not bring pruned history back.
While `settings.json` cannot be read, nothing is pruned.

OpenCode reads its SQLite database and older JSON history. Antigravity reads local conversation
databases, including iglo.code-managed profiles. Set `OPENCODE_DATA_DIR` or `ANTIGRAVITY_DATA_DIR` on the
server to read a different data directory; comma-separated paths read multiple directories.

Grok Build reads account usage from its API for the account you signed in with in iglo.code or set as
`CURSOR_API_KEY`. This includes headless iglo.code sessions and desktop usage across machines; the same
account counts once across connected environments. iglo.code does not estimate missing tokens from
conversation text.

Usage includes each configured account's history, including disabled accounts. Custom homes follow
the account's home setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, or `COPILOT_HOME` environment
variable. Pi reads `~/.pi/agent/sessions`, or the `sessions` directory under
`PI_CODING_AGENT_DIR`. Set `PI_CODING_AGENT_SESSION_DIR` to read a different session directory.
To include sessions saved through `--session-dir` or Pi's `sessionDir` setting, set this environment
variable to the same directory. Pi includes recorded tool and summary costs under `Tools/summaries`.
Muse Code reads native session history, including child sessions, from the home reported by the
configured Muse CLI. Its environment settings, including `XDG_DATA_HOME`, apply. Models without
known prices still contribute tokens and appear as unpriced; set custom prices to estimate their cost.
Use absolute paths or `~/` paths in the account's environment settings; relative environment paths
depend on each project's working directory and cannot be reliably discovered by Usage. Accounts
sharing a history directory count once.

Mistral Vibe history is read when a Mistral Vibe agent is configured (registry agent `mistral-vibe`,
or a local command whose name contains `vibe`): from `~/.vibe/logs/session/unified`, or the
`logs/session/unified` directory under `VIBE_HOME` set on the agent instance's environment or the
server. Each session counts once with its lifetime token totals, attributed to the day of its last
update, so a session resumed on a later day lands on that day. Vibe records tokens but no dollar
cost, so costs are estimated from the shared price table; model IDs with a trailing build number
(such as `mistral-large-4-0-3`) price at their base (`mistral-large-4-0`).

The server saves its first hostname in `<iglo.code home>/usage-host-id`, so a recreated container keeps
its usage identity when the iglo.code home is persisted. Set `IGLO_CODE_HOST_ID` to choose the identity
explicitly.

When your app and server support different providers, usage totals may cover only the providers
your app understands. Update the app to include newly supported providers.

Use the environment dropdown to filter costs, tokens, and limits. All
environments are selected by default. The dropdown shows which environments are still scanning;
results appear as each one responds, and figures still updating are dimmed. Grok Build shows its last
saved totals first, then updates them when its API responds.

If recent work is missing or a new model shows no cost, refresh to rescan session history and
update model pricing.

## See your year in Wrapped

**iglo.code Wrapped 2026** is a short story about your year: your models, your hours, and what your agents did across all your computers. It ends with a card you can share.

- **Open it**: Click the gift in the sidebar, run **Open Wrapped 2026** from the command palette, or type `/wrapped` in the composer.
- **All your computers**: Every connected environment counts. One that is offline still counts if this device read it before. An environment on an older iglo.code is read from its threads, so some numbers are missing.
- **Other tools**: Wrapped can compare iglo.code with what your agents cost everywhere. It counts the agents shown in Usage: turn off **Show in Usage** for an agent in **Settings → Providers** to leave it out of both.
- **Prices** are API-equivalent estimates, not what you paid, and start when iglo.code began storing token counts.
- **Rankings** compare you with people who use T3 Code, the project iglo.code is based on. They are looked up on your device, so Wrapped itself sends no numbers anywhere. The card has no project names, computer names, or prices.

## Read usage from the CLI

Run these commands on the machine hosting your iglo.code server. Each prints one JSON object for
the running local environment. Use `--base-dir /path/to/iglo.code-home` or `IGLO_CODE_HOME` to
select another local server.

```sh
iglo.code usage limits
iglo.code usage tokens
iglo.code usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages,
reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check
`notices` for failed readings. The command never refreshes providers or spends reset credits.

`tokens` and `cost` report daily totals by model. Each date defaults to today in UTC. Both dates
are inclusive. Token totals count reasoning tokens once. Costs estimate what the same usage would
cost at API rates. In `cost`, check `cacheSavingsStatus` before using `cacheSavingsUsd`. Check
`unpricedRecords` for records with no known price.

## Measure usage per thread

Ask an agent how much a thread or a project costs in tokens; it reads the numbers with the
`thread_usage` tool. A thread report lists each turn's input, cached input, and output tokens and
how full the context window was. A project report ranks its threads by latest activity, context
size, total tokens, or context growth.

**Context growth** shows whether a long-lived topic stays cheap: the median context of the last 5
turns divided by the median of turns 3 to 7. Only finished turns that reported their context count.
It needs 8 such turns, and from 20 turns on a ratio of at most 1.2 meets the target. To check it, ask
"is this thread's context growing?", or ask for the project's threads ranked by context growth.

Counts cover a thread's main agent; delegated tasks have their own threads. A run that failed or
was cancelled before the provider started a turn is not listed or counted. A project report reads
the whole turn history of the project's threads, so it takes longer on a large project.

What a provider does not report stays empty rather than estimated:

- Pi reports context size but no per-turn token totals.
- ACP agents, including Google Antigravity, have context size only for turns during which the
  agent sent it. A report sent after a turn ends does not count for that turn, and turns that ran
  before this feature have none. Per-turn tokens and the context window size also depend on the
  agent.

## Set custom model prices

Open the environment dropdown on **Usage**, then choose **Model prices** to add,
edit, or reset a model's estimated price. **Apply to** starts with your current Usage filter;
choose all environments or select individual destinations. Enter the exact model ID and USD
rates per million input and output tokens. You can enter any model ID, including models
without public pricing. When a model on **Usage** has no known price, select it under
**Breakdown** and choose **Set price** to open this table with that model added.

Cache read and cache write rates are optional and use the input rate when blank. Enter `0` for
tokens that are free. Saved prices replace automatic pricing for all of that environment's
history and are shared with clients connected to it. When environments have different prices,
cells show **Mixed**. Edit rates directly in the table, then choose **Save changes** to apply all
edited rows. Untouched cells keep each environment's rate. Select one environment to inspect its
prices. **Reset to automatic** marks a model's override for removal when you save; you can undo
it before saving.

To count one model as another, such as a preview model under its released name, enter the target
model ID under **Map to**. The mapped model no longer appears on **Usage**: its tokens and cost
move to the target model and use the target's price. Clear **Map to** or reset the row to show
the model on its own again.

Each destination reports whether the change saved. Offline or unavailable environments are
marked **Not saved**. Reconnect them and choose **Retry failed saves** to finish the same change
without writing again to environments that already saved. Changes are not queued after you close
the dialog.

## Show only some models

To count only some models, or to leave some out, add `usageModelFilter` to the server's
`settings.json` in its `userdata` directory, such as `~/.iglo.code/userdata/settings.json`:

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

`include` keeps only the listed models and `exclude` leaves the listed models out. `provider` is
one of `claude`, `codex`, `cursor`, `grok`, `opencode`, `antigravity`, `pi`, or `muse`; omit it
to match a model ID from any provider. Use the model ID that Usage shows without **Map to**, such
as a provider-prefixed ID for Pi. Filters apply before **Map to**, so a model you leave out is not
counted under its mapped name. Usage applies each environment's own filter. Remove the setting to
show every model again.

If the setting is invalid, Usage ignores it and shows every model, and the next save of any other
setting removes it from `settings.json`.

## Track subscription limits

**Usage → Limits** pools every subscription account it can see per provider, so with several Codex
or Claude accounts across your enabled environments and hubs you read one number per window rather than a
list. Each window card shows how much of the pool is left and a bar with one segment per account,
kept in the same column across windows. Accounts are ordered by their next 5-hour refill, soonest
first. For an account with no weekly quota left, this is when its session becomes usable again.
The first available window is used when no account reports a 5-hour limit. A gap means the
account does not report that window. When the provider reports reset times, the card also says
when the next reset lands and how much it hands back. The hatched
part of a segment is what that reset restores. Tap a segment or account row for the account's plan,
where it is signed in, and its reset time. On web, you can hover too. Codex and Claude accounts
with banked reset credits show a ticket count and the **Use reset** action in the account details.
Claude resets are not available when the server runs on macOS, where Claude keeps its login in the
Keychain. On narrow screens, numbered rows below
the bar show each account's quota, countdown, and credits. Tap a row to open its details.

The same account signed in on more than one environment, or reported by a hub as well, counts once.
Filter with the environment dropdown to see what a single machine has.

When a Claude or Codex account has no overall weekly quota left, its pooled session contribution
shows 0% left. The next refill depends on both reset times: an exhausted session must also reset,
and a partly spent session may only regain its unused portion when the week resets. Missing or
stale reset times have no refill estimate; refresh Limits for a new reading. Claude's
model-specific weekly allowances keep their reported values.

Opening Limits checks the selected connected environments automatically. Each client waits at
least five minutes between automatic checks of an environment, including after a failed check.
If a window still looks stale, refresh Limits to re-check every provider and hub. When a provider's
checks keep failing, its limit cards are dimmed and say since when the reading is stale, and note
the failure reason when the provider reported one; a window whose reset time has already passed
reads as reset rather than exhausted.

By default, models whose active usage limit is exhausted for longer than the configured grace
window (60 minutes in **Settings → Threads → Usage limits**) are hidden from agent model lists,
blocked for new agent runs, and badged **Limit reached** in the composer model picker. They become
available again automatically as soon as their reset enters the grace window or quota refills.

Pick `/usage-limits` from the composer's command menu, or send it as a message, to check the
current model's limits without leaving the conversation. The result opens above the composer and
closes when you dismiss it or send your next message. It uses the same snapshot as **Usage → Limits**, so it does not run the agent or refresh
anything. The command is offered only for providers that appear under **Usage → Limits**.

To keep them in view, turn on **Usage limits** in **Settings → Appearance → Thread details**, or right-click the thread details card.
The bottom of the thread details card then shows how much is left in each limit window of the
current provider account. Some windows, such as a weekly Opus limit, count only one model. Hover a
row to see when it resets and your pace. Turn on **Context window** to also show the thread's
context use against the model's limit. A tick on the bar marks where the provider compacts
automatically, when it reports that point. iglo.code can also compact or rotate threads near the limit; see
[Compact long threads](./providers-claude.md#compact-long-conversations). Drag the grip at an item's left edge to move it on the thread details card.

OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected
workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).

OpenCode Go reports its session, weekly, and monthly allowance when OpenCode runs locally in
the environment. iglo.code cannot report limits for external OpenCode servers because their credentials
belong to the remote server. Limits need an OpenCode Go API key, or an OpenCode Console connected
in OpenCode with an API key. A Console browser sign-in alone does not report them. You can also add
your Go API key as `OPENCODE_API_KEY` in the OpenCode instance's **Environment variables**, then
refresh provider status. Grok Build reports
its monthly allowance, including separate Auto and API usage, for `CURSOR_AUTH_TOKEN` when it is set,
otherwise for the account you signed in with in iglo.code or set as `CURSOR_API_KEY`.
Sign-in and API keys report limits only with the default API endpoint. If you configure a custom
endpoint, use an explicit `CURSOR_AUTH_TOKEN` for limits.

Muse Code reports its session and weekly windows and its tier once the Muse CLI has run in a thread.
Until then it shows no limits. Readings are not kept across a server restart.

Google Antigravity sign-ins report their Gemini and shared Claude/GPT five-hour and weekly
limits through `agy usage`, which needs Antigravity 1.5.22 or newer.

API-key accounts may not report subscription limits. This also applies to Claude connections
using a proxy through `ANTHROPIC_AUTH_TOKEN`.

## Connect a CLIProxyAPI hub

To see pooled accounts, open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub**. Choose the
environment that will connect to the hub and enter its URL and management key.

The hub's Codex, Claude and xAI (shown as Grok) accounts appear under **Usage → Limits**;
accounts for other providers, including Antigravity, are not read. Codex accounts show banked reset credits; select an
account and choose **Use reset** to redeem one. No hub plugin is required.

This connection supplies usage information; configure
the provider separately to send agent requests through the hub. A thread uses the hub's limits and
reset times only when its provider's endpoint has the same address as the hub, for example
`http://127.0.0.1:8317` for both. Remove the hub from the same settings section when you no longer
need it.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#other-routers).

## Connect an HTTP quota source

In **Settings → Providers → Usage sources → Add source → HTTP quota source**, choose the environment that can
reach your quota server and enter the full endpoint URL. If the endpoint requires authentication,
supply a bearer token. The selected environment sends a read-only GET with
`Accept: application/json` and shows the result in **Usage → Limits**.

Return JSON in this format, with stable IDs for accounts and their windows.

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

Set `kind` to `session`, `weekly`, `monthly`, or `other`. Use a percentage from 0 to 100 and
omit `resetsAt` when the reset time is unknown. Your quota server handles the upstream provider
credentials and APIs. Set the optional `providerInstanceId` to the exact instance ID configured for that environment
in **Settings → Providers**. The account’s quota windows then appear in the
thread details usage card when that instance is selected. Accounts without
a binding still appear in **Usage → Limits**.

## Keyboard shortcuts

Open Usage from the command palette. While on Usage,
press `C`, `T`, or `L` for Cost, Tokens, or Limits while not typing in a field.
Use `Ctrl+Shift+1/2/3/4` (`Cmd+Shift+1/2/3/4` on macOS) for the past
24 hours, 7 days, 30 days, or 90 days. Period shortcuts do nothing on Limits.
Press `Escape` to return to the previous page. Customize these shortcuts in
**Settings → Keybindings**.
