# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading iglo.code permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser safe.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated iglo.code MCP server to the provider. Keep turns running if it's unreachable.
  Its key is `iglo-code`, plus `iglo-code-direct` for `thread_wait` and `delegate_task`. Selectors use
  `mcp__iglo-code__*` (Pi also gets `mcp__iglo_code__` aliases). Claude registers a per-thread
  `iglo-code-<thread>` entry. Thread links from these tools use upstream's hosted origin, which this
  fork does not run, so they do not open an iglo.code server.
- `background_wait` marks which background tasks a turn waits for. Codex and Grok publish none, so
  the text generation model infers the wait there.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota limits as `usage_limit` with the reset time when known. When the provider tells a
  short rate limit apart, keep the ordinary failure class and set `rateLimited` on the event.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
- A captain only talks and coordinates. Leave out T3's general instructions and remove the agent's own
  tools where the provider allows it. Never narrow the modes of the threads it runs.

## Provider installs (fork)

iglo.code owns no provider install. Install runs the vendor's official command on the device
([vendorCliInstall.ts](../../packages/shared/src/vendorCliInstall.ts)) and links to where it put the
CLI. Never download into the iglo.code home, pin a version or add a remove action. A copy in
`tools/` from an earlier release is only run, read-only, when no device CLI exists.

Service PATHs are short, so the server appends the usual install folders (`listExistingPosixCliDirs`)
after the login shell's PATH, then every vendor install folder whether or not it exists yet. Drivers
copy this env when built, and a CLI installed later must resolve without a restart. Follow a
version-manager shim (mise) to the install it dispatches to, so its npm global updates through that npm.

## Antigravity sign-in (fork)

- The default Google account shares the device's CLI profile: `~/.gemini` with the `antigravity-cli`
  app folder, passed as launch flags. Write no settings, skills or MCP config there. Methods that need
  iglo.code's own credentials (API key, Agent Platform, Gemini Enterprise) keep a private profile.
- A Linux user bus can exist without a keyring. agy 1.6.1 then reports a file fallback yet misses the
  unified sign-in from an SSH shell. Use file storage for the default instance only when the bus lists
  neither an owner nor an activatable service for `org.freedesktop.secrets`. This covers logins,
  sign-out, sessions and usage. Keep native selection if the bus cannot be inspected. Forcing files or
  inheriting SSH variables hides desktop keyring accounts.
- Without `SSH_CONNECTION`, ACP `authenticate` and `acp --login` open a browser, so the device profile
  skips `authenticate` and shadows `xdg-open`. Identify a device account with `agy login --status`.
- Text helpers (titles, commit messages, bot routing) run in a disposable profile that takes only
  the stored sign-in from the real one, as links (Windows copies it). Hooks, plugins, MCP servers and saved approvals can run tools before a helper can
  refuse, and hiding the provider from text pickers because of them left users unable to pick it. The
  profile is named `.gemini` for the device account, since that name selects its sign-in environment.
- ACP has no quota method, so limits come from `agy usage --json` run by the same executable with the
  session's environment. Never copy credentials or fall back to another install's sign-in.
- `agy usage` ignores GEMINI_HOME. An extra instance's sign-in is the profile's file
  (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), so the read points HOME at a folder whose
  `.gemini/antigravity-cli` links to the profile's `antigravity-acp`. The default macOS instance reads
  the login Keychain from the real home. Readings pool across environments by a hash of the stored
  sign-in's e-mail, read in place and never copied.
