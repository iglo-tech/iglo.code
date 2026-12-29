# Providers

Provider protocols, account ownership, permissions, and capabilities belong at the
[adapter boundary](../../packages/provider-core/src/server/ProviderAdapter.ts). Orchestration and
clients read declared capabilities, never provider names.

## Identity and integration shape

- **App IDs are primary; provider IDs are refs.** Never match native provider IDs globally without
  provider/session/thread scope, and never let child provider turn completions close a parent run.
- **Route by provider instance, not driver kind.** Session state, catalogs, and credentials belong
  to a provider instance so two accounts on the same driver cannot share mutable state. Strip
  ambient credentials the instance did not configure.
- **Strict ACP compliance for non-first-party agents.** Generic
  [ACP Registry](../user/providers-acp.md) and local ACP commands follow the ACP specification
  strictly—never deviate from the spec or add agent-id checks, vendor extensions, or
  driver-specific workarounds in the shared ACP adapter for non-first-party agents. If an upstream
  ACP agent deviates from or lacks part of the spec, let orchestration degrade through capabilities
  rather than special-casing it here. Dedicated ACP flavors (over `packages/provider-acp`) are
  reserved for first-party drivers that need behavior outside the ACP spec; native
  `ProviderAdapter` adapters are only for non-ACP protocols.
- **Package boundaries.** Providers live in `packages/provider-<name>` (see
  [Pi](../../packages/provider-pi) as reference). Server code imports only
  `@t3tools/provider-core/server/*`, contracts, and shared, reaching host capabilities through
  `ProviderHost` rather than `apps/server`. Client definitions (`./client`) must stay browser- and
  React Native-safe.

## Choose the integration shape

The generic ACP integration excludes per-agent branches, private vendor RPC or HTTP calls, and
readers for a vendor CLI's credentials or history. A dedicated driver requires a maintainer's
explicit decision to own that integration. Existing exceptions establish no precedent.

Decline workarounds for agents that violate the ACP spec and ask the author to file an issue with
the agent's maintainer, including a minimal protocol transcript and the relevant spec section.
Missing portable capabilities belong upstream in ACP. Vendor-neutral primitives, including shared
ACP text generation and user-hosted HTTP quota sources, are welcome.

A misleading permission guarantee in T3 is a T3 bug. Correct the shared behavior so the capability
and permission claims match what the protocol can enforce.

## Honest capabilities and permissions

- **Declare only what the provider actually supports.** Turn off fork, rollback, steering, or
  subagent capabilities the provider lacks so orchestration degrades cleanly (for example, portable
  context handoff for forks). A capability left enabled that fails at runtime is a bug.
- **Never emulate missing permission modes.** Expose only modes the provider enforces natively; do
  not fake a mode by auto-answering approvals in T3. Unoffered stored modes fall back to Supervised.
  Pass native approval and question option IDs through unchanged, and ensure every request can be
  declined.
- **Hide plan mode unless it produces proposed-plan cards.**
- **Startup phases come from real signals.** An adapter reports the step a starting turn is on as
  `startupPhase` on its provider session, and only when the protocol says so: a notification or an
  awaited request with one meaning, never a timer. Clear it the moment the provider can be doing
  something else. Clients show it until the run's first output. A session that serves several
  threads names the one it describes with `startupPhaseThreadId`.
  Before a turn opens, even before the server has the send, clients show "Starting" only when the
  session is not live or reports a phase. A live session with no process reports `launch` while no
  turn is open; an open turn, even one being stopped, would read it as starting.
  Nothing an adapter emits during `openSession` is visible, because the session is not attached yet.
  Turn start republishes `runtime.providerSession`, so a phase that spans it must be on that record.
- **Reject conversation rollback before touching files** when the provider cannot roll back its
  conversation (see [checkpoints](./01_architecture.md#turn-completion-and-checkpoints)).

## Process, setup, and security boundaries

- **Health checks must stay passive.** Background status and model probes must never open a session
  that starts MCP servers, runs hooks, or launches a login flow. Reserve heavier probes for explicit
  refresh or setup.
- **Default Antigravity Google accounts share the device's CLI profile.** Use
  `~/.gemini` with the `antigravity-cli` app folder, passed as launch flags; iglo.code writes no
  settings, skills, or MCP config there. The default instance keeps a private profile when its
  method needs iglo.code's own credentials (API key, Agent Platform, Gemini Enterprise).
- **A Linux user bus can exist without a keyring.** With a reachable bus but no Secret Service,
  agy 1.6.1 reports a file fallback yet misses the unified sign-in from an SSH shell. Use file
  storage for the default instance only when the bus lists neither an owner nor an activatable
  service for `org.freedesktop.secrets`. This applies to new logins, sign-out, sessions and usage.
  Keep native selection if the bus cannot be inspected. Forcing files or inheriting SSH variables
  hides desktop keyring accounts. Without `SSH_CONNECTION`, ACP `authenticate` and
  `acp --login` open a browser, so the device profile skips `authenticate` and shadows `xdg-open`.
  Use `agy login --status` to identify a device account when available.
- **Antigravity quota reads use the session's sign-in.** ACP has no quota method (a `/usage`
  prompt reaches the model), so limits come from `agy usage --json` run by the same
  executable with the session's environment. Never copy credentials or fall back to another
  install's sign-in. `agy usage` ignores GEMINI_HOME: on Linux and macOS an extra instance's
  sign-in is the profile's file (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`), so the read points HOME at
  a folder whose `.gemini/antigravity-cli` links to the profile's `antigravity-acp`; the default
  macOS instance keeps its sign-in in the login Keychain, found from the real home.
  The same stored sign-in carries the only account identity: readings pool across environments
  by a hash of its e-mail, read in place and never copied.
- **Updates run only through a provably owning installer.** Prove ownership from the resolved
  executable path (or use a self-updater that checks its own install); leave ambiguous, pinned, or
  read-only installs (such as Nix) manual-only. A version-manager shim (mise) is followed to the
  install it dispatches to, so a mise Node's npm global updates through that npm.
- **iglo.code owns no provider install.** Install runs the vendor's official command on the device
  ([vendorCliInstall.ts](../../packages/shared/src/vendorCliInstall.ts)) and links to where it put
  the CLI; there is no download into the iglo.code home, pinned version, or remove action. A copy
  in `tools/` from an earlier release is only run, read-only, when no device CLI exists, and is
  never deleted. Service PATHs are short, so the server appends the usual install folders
  (`listExistingPosixCliDirs`) after the login shell's PATH, then every vendor install folder
  whether or not it exists yet: drivers copy this env when built, and a CLI installed later must
  still resolve without a restart.
- **Attachments stay outside the project workspace.** Never copy uploads into the project tree to
  bypass a provider's sandbox or approval rules.
- **iglo.code MCP tools.** Inject the thread's authenticated MCP server so agents can reach iglo.code tools, and keep turns
  working if that server is unreachable. The provider-visible key is `iglo-code` (every tool except
  `thread_wait` and `delegate_task`) plus `iglo-code-direct` (those two), tool selectors use
  `mcp__iglo-code__*` (Pi also gets `mcp__iglo_code__` aliases), and Pi reads `IGLO_CODE_MCP_URL` /
  `IGLO_CODE_MCP_BEARER_TOKEN`. Claude registers a per-thread `iglo-code-<thread>` entry.
  `background_wait` marks which background tasks the turn waits for; Codex and Grok publish none,
  so it is unsupported there and the text generation model infers the wait instead.
  Thread links the MCP tools return use upstream's hosted app origin, which this fork does not
  run, so they do not open an iglo.code server.

## Model manifest

The bundled [`model-manifest.json`](../../apps/server/src/provider/model-manifest.json) enables
offline startup while remote fetches from `main` update metadata between releases. A bundled
manifest outranks the cached remote copy by `updatedAt`, so **bump `updatedAt` on every edit**.
Declare broken-version minimums in the manifest policy rather than as driver constants. Test catalog
and adapter semantics with synthetic model names so adding a model never requires duplicating config
in tests.

## Cross-provider traps and testing

Prove adapter behavior with replay fixtures recorded from the real provider and replayed through the
real orchestrator, adapter, and projections. Hand-written protocol frames guess at wire behavior; use
unit tests for pure logic and failure paths a real provider cannot trigger on demand. Drive new
adapter tests through `@t3tools/provider-testing/adapterHarness`, wire every `ProviderAdapter`
into `@t3tools/provider-testing/adapterContract` for shared lifecycle and fault conformance, and
reuse `@t3tools/provider-acp/testing` (`makeAcpContractDriver`, `AcpScript`) across ACP flavors
instead of copying runtime stubs or JSON-RPC frame builders.

Traps that have broken multiple adapters:

- **Lazy config advertisement.** Providers often advertise options only after a session opens or a
  model runs. Wait for advertisement before applying settings, and skip unoffered stored options
  rather than failing.
- **`"Default"` is a sentinel, not a model ID.** Never send it to a provider; clear or reset the
  session's model selection instead.
- **Early Stop.** Cancelling before the provider registers the prompt can be ignored or strand a
  session. Gate cancellation on the provider's turn-started signal.
- **Work outliving a turn.** Background tasks, subagents, and provider-initiated continuations can
  report after T3's turn settles. Route subagent updates by subagent (not active run), request
  continuations when needed, and report pending background work so idle cleanup does not kill the
  session. A detached server the agent started, such as a dev server or a database, also ends with the
  provider process, and no provider reports it. Check for a listening one before any optional
  process replacement.
- **Terminal settlement.** Every terminal path (completion, Stop, provider error, process exit) must
  settle open tool calls, subagents, and pending requests.
- **Usage limits.** Classify quota/rate-limit errors as `usage_limit` (with reset time when
  available) rather than generic failures.
- **Symlinked workspaces.** Test symlinked paths (such as macOS `/tmp`); providers that compare
  canonical paths break if cwd handling disagrees.
