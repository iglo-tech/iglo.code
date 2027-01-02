# Product decisions

Durable iglo.code product and UX invariants. See
[fork-differences.md](../../.agents/skills/sync-upstream/fork-differences.md) for the
implementation-level sync checklist and [docs/user](../../docs/user/) for user guides.

## Fleet-wide views

- **No forced machine picker.** Lists (threads, workflows, run history, and Fleet/Usage views) aggregate across all connected and linked machines by default. Machine identity is secondary metadata, and actions route directly to each item's owning server.

## Fleet monitoring and diagnostics

- **Quiet when healthy.** Health checks run automatically in the background as samples arrive; healthy machines show only their normal readings with no separate check button and no "all good" banners.
- **Browser Refresh for deep checks.** Refreshing the Fleet page triggers a deeper read-only diagnostic check per available machine (recent Linux kernel kills, scheduled service restarts, and optional doctor). Show only detected problems.

## Built-in browser (Ardia) and thread desktop

- **Shared signed-in Ardia profile.** The built-in browser runs against the host's persistent signed-in Ardia profile (one minimized agent window per profile). Incognito/disposable profiles and per-thread profile pickers are intentionally absent; native OS dialogs and downloads stay on the host; upstream's browser login/cookie importer was intentionally removed and stays out.
- **Pinned Ardia CLI.** The server pins the resolved desktop Ardia CLI across restarts (`apps/server/src/preview/ArdiaCli.ts`) because Ardia control consent binds to the `ardia-core` binary hash and path. Only explicit browser setup replaces a missing or outdated pin.
- **Thread desktop preview.** Private Linux desktops (`thread_desktop`) stream and accept input through Preview's existing authenticated WebSocket like the built-in browser preview, without extra sharing controls or touching host-level remote-desktop services.

## Vendor provider CLIs and account isolation

- **Official vendor installers only.** Install and update provider CLIs strictly through each vendor's official installer on the device (`packages/shared/src/vendorCliInstall.ts`). Never ship custom binary downloaders or sync provider binaries across machines.
- **Default shared, extra instances isolated.** Keep each provider's default CLI sign-in shared with the device. For Antigravity, non-default extra instances isolate token storage (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE`) and `usage-home` on both Linux and macOS, while the default macOS instance keeps the real home/Keychain and default Linux falls back to file storage only when the user bus lacks Secret Service.

## Bots dashboard

- **Explicit-only cards.** Dashboard cards are created only via `bot_card_post`. The one exception is a card about work that stands still, which the server posts because no agent is left to do it.
- **Never switch models automatically.** Stuck work is retried once on its own model. After that the owner chooses, with nothing preselected and no fallback list.
- **No other automatic cards.** Never auto-post plain assistant turns, progress updates, or internal coordination as `reply` or `result:*` cards.
- **Plain-language cards without GitHub links.** Visible card text must explain changes and trade-offs in plain language without pull request/issue numbers or GitHub links (enforced before posting to Fleet).
- **Unified thread UX.** Bot composer, full attachments, and Browser Preview share components and behavior with regular threads rather than maintaining stripped-down copies.

## Quota-based model availability

- **Grace-window hiding and blocking.** Models whose active blocking quota window is exhausted past `usageLimitResetGraceMinutes` (default `60` minutes in **Settings → Threads → Usage limits**; `0` hides immediately, `null` disables hiding; unknown reset counts as unavailable) are hidden from `orchestrator_capabilities`, blocked for new local and remote agent starts, and badged **Limit reached** in the composer model picker.
- **Per-pool isolation and automatic restore.** Exhaustion is tracked per model/quota pool so unaffected pools stay available, and hidden models restore automatically as soon as their reset enters the grace window or quota refills.
