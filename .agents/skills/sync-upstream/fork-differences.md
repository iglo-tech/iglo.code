# Intentional fork differences

Treat these as preservation criteria for every import, including changes that
merge without conflicts. They describe behavior to retain; reconcile upstream
improvements at the affected boundary instead of freezing an old implementation.
Change a fork decision only when the maintainer requests it. Keep this list
current when an authorized change replaces a decision.

- **Stop follows every continuation.** `interruptRunFollowingRestart` also follows usage-limit and
  manual continuations: `continuesSource` walks back through `continuationSource`, where upstream
  reads only `restartContinuationOfRunId`, and Stop on a limited run revokes its armed recovery
  (`UsageLimitRecoveryWorker.test.ts`).
- **Quota waits and updates.** Buffered provider wakes bypass delegate admission so their
  terminal result can arm recovery. Keep quota-held prompts interruptible. Idle updates
  recheck confirmed reset times at handoff and count live tasks separately from finished
  commands awaiting a quota-rejected wake. Preserve a parked prompt across a settings
  change and carry finished command outcomes into the single quota resume after restart.
  The parent badge discounts parked children while Stop and archive still see them.
  Surface confirmed active quota limits on `orchestrator_capabilities`, filter out models
  whose exhaustion reset exceeds `usageLimitResetGraceMinutes` (default 60 minutes, `0` to
  hide immediately, `null` to disable; unknown reset counts as unavailable), block new local
  and remote agent launches (`delegate_task`, `thread_launch` with a run, `create_threads`
  with a prompt, and `thread_configure` switching to an unavailable model) while leaving
  future `schedule_task` edits and durable workflow step launches intact, keep models within
  the grace window available and eligible for visible quota waits in `DelegateLaunches`,
  fail quota-blocked delegate starts immediately with `usage_limit` when
  `autoResumeLimitedThreads` is off and the reset exceeds the grace window, badge
  quota-unavailable models in the composer model picker, and expose `delegateQuotaPaused` /
  `delegateQuotaResetAt` on MCP `task_status`, `thread_read`, and `thread_list` results.
  `acquire` in `DelegateLaunches` applies upstream's five-minute cap only to callers that pass no
  options; the fork's callers keep waits of any length visible. A start that may not wait
  ends with `DelegateQuotaExceeded`, and a gateway refusal holds only the model it named.
- **A limited child keeps its task open.** While a delegated child will resume at its reset, its
  task stays `running` and its parent gets no result (`childAwaitsLimitResume`). Calling the
  resume off, settling or archiving the child reports the outcome. Upstream reports the failure
  at once and wraps the resume in a follow-up task, so its test expectations differ here
  (`UsageLimitRecoveryWorker.test.ts`, `TaskCancelUsageLimit.integration.test.ts`, and the
  unarchive story in `ThreadLifecycle.story.ts`, where an archived thread never resumes).
- **Unsent drafts follow the user.** Ported from the unmerged upstream PR pingdotgg/t3code#67310, web only.
  The fork adds: `writeId`/`unanswered`/`landed` on the write RPC and the `composer_draft_writes` table, so a
  device that missed a save's reply cannot bring back a draft sent elsewhere; `busy`, which holds incoming text
  during composition and dictation; no incoming change or save while an edit is pending; a cleared draft syncs at once;
  a flush on `visibilitychange`; the caret kept by its words (`moveCaretWithText`); edits in different places joined (`mergeEdits`); a restored backup cannot hide or overwrite newer text (`doubtful`); and `captain` on a new chat.
  The tables come from the fork-only migration `201_SyncedComposerDrafts`. If upstream merges its own
  `ComposerDrafts` migration, append it under upstream's name with `CREATE TABLE IF NOT EXISTS` and keep 201.
  Attachments and context chips sync too, which upstream's PR does not do: a draft has `items` beside its text
  (`items_json`, fork-only migration `203_ComposerDraftItems`), merged by `contextId`. Only the clients read an item's
  `data`. Servers announce `keepsItems` in the snapshot; without it a client keeps such a draft to itself.
  The upload sweep moved from `config.ts` to `composerDrafts.ts` and spares files that a draft names
  (`uploadsHeldByDrafts`); `assets.createUrl` needs the operate scope for an unclaimed upload.
  Tests: `composerDrafts.test.ts`, `composerDraftSync.test.ts`, `AttachmentUpload.test.ts`.
- **Voice choices are shared, not per device.** Upstream keeps the transcription destination, raw audio and cleanup
  consent in each browser's localStorage. Here they are client preferences (`voiceAudioChoice`, `voiceRawAudio`,
  `voiceCleanupGrant`) that sync through the server and Fleet, so one consent covers every client.
  `legacyVoiceChoices.ts` imports an old browser choice only when none is shared. Upstream also hides the
  composer mic until Settings has a destination (`offerSetup: false`) and uses the local host without asking.
  The fork's thread, new-thread and bot composers show it, and the first press anywhere opens
  `VoiceDestinationPicker`. The collapsed phone composer has a mic too. An unreachable, unlinked or unsupported destination explains itself and never falls back.
- **No `WatchWorker`.** Upstream's `process/WatchWorker.ts` and `watch.raw.cjs` work around a Windows
  stall. The fork ships no Windows build and leaves them out.
- **Workflow usage limits.** Only a step's open wait may resume its limited turn, including
  on a peer or a borrowed thread. Preserve the persisted workflow message keys and the
  continuation links. The general recovery worker must also skip old arms whose step
  has since ended or moved on. A person's explicit resume or later independent turn
  keeps normal thread recovery.
  A turn a usage limit ended keeps the fork's `limited` ending and carries upstream's
  `usageLimited` flag beside it. Only the flag skips the unused retry round after a pause,
  so runs journaled before it existed replay the same way.
  A turn whose result is lost here ends `unknown` and is stopped before the fallback. A linked
  machine out of reach ends `unreadable` after upstream's repeated reads, and its turn is left alone.
- **Workflow agents in running counts.** Upstream's `runningSubagentCount` counts a workflow's agents,
  each of which has its own shell. Code that subtracts child threads from the count (bot sidebar,
  `isThreadRunningForUpdate`) reads the fork's `distinctRunningSubagentCount`, which counts a workflow once.
- **Workflow visibility.** Preserve the collapsed, project-scoped Workflows shelf and its
  live subscription beyond the history window. A run belongs to its subject's project,
  else its step threads', else the one it was started from (`originProjectId`, which
  `iglo.code workflow start` takes from the calling thread and child runs take from their
  parent's subject or origin). A run with
  none shows in every project scope. The shelf remembers whether it is open, and shows with no active run too wherever a
  server is known to have workflows on, connected or not: it holds the way to all runs. Keep one compact row per run with a muted pause icon.
  A row reads its state as the run's page does: the sidebar feed carries `asks` in place of
  questions, and the rail's badges and Needs you filter count those runs with the threads. Use the tooltip to distinguish
  agent snoozes from workflow wake times. Keep step threads out of the thread shelves.
  A run opens alone, like a thread: `/workflows?env=…&run=…` without `view` is
  `WorkflowRunPage`, with its row marked in the sidebar. The page of all runs always names its
  `view` when it names a run. Upstream opens every run in that list and collapses the app
  sidebar on the page; keep both out. That page lists the runs of every connected server together,
  as threads are, where upstream picks one server: a run is identified by server and run id, and
  every action goes to its own server.
- **Browser verification.** Keep autonomous browser testing in AGENTS.md and
  test-t3-app, with isolated profiles, fixtures and dev state.
- **No multi-client parity rules.** The fork ships only web, so upstream's
  `docs/internals/18_client-parity.md`, the Macroscope `Surface Parity` check, the PR
  template's Surfaces section, its CodeRabbit rule and the matching AGENTS.md wording stay out.
- **Mobile composer.** Disable prompt send shortcuts on touch-first devices and
  while the software keyboard is open. Keep desktop shortcuts at any window width.
- **Citation comment editor.** Show only Cancel and Save, without upstream's Send
  button and shortcut hints (#51933). Command/Ctrl+Enter still saves and sends.
- **Project links in thread details.** Keep the GitHub repository and Codespaces
  links in place of the project editor picker across machines. File previews
  retain their editor picker.
- **Identity and repository tooling.** Keep the iglo.code name, branding, README,
  repo-local skills, and fork-specific AGENTS.md guidance. Preserve the
  [PR workflow](../../../AGENTS.md#pull-requests) for independent review,
  default merging and owner approval of UX-changing features. User-facing, CLI,
  server, i18n, and agent-facing product copy uses `iglo.code` rather than
  `T3 Code` (enforced repo-wide by `check-fork-identity.ts`, with explicit
  attribution exceptions only). The Kropka agent icon set
  (`assets/iglo`, `apps/web/public` favicons, 192/512 px app icons, and
  `manifest.webmanifest`) replaces upstream's T3 icons; keep the installable web
  app's manifest entries and content-based icon URLs so Chromium detects replacements. Keep the
  install popup (`InstallAppPrompt`), its early event capture in `bootstrap.ts` and the Install app
  row in Settings. Chromium needs no service worker for them, so add none. The answer to the popup
  stays per browser on purpose: each device installs its own copy. Standalone pages (`ui/standalone-page.tsx`: error,
  pairing, connect) show the `iglo.code` name and `IgloCodeIcon`. Use the same icon for thread creation and iglo.code tool activity. Upstream attribution
  and internal code names that never leave the process (`@t3tools/*` packages,
  the `t3` workspace package, TypeScript identifiers, source file names) remain
  valid; renaming them generally causes merge conflicts. At the maintainer's
  request, Antigravity-owned identifiers, runtime labels, and state files use
  `iglo-code`; legacy state filenames are read only to preserve
  existing profiles, and ACP/package API names remain upstream-owned.
- **Provider CLIs install only through the vendor's own installer.** Install (Settings, Welcome,
  `provider_install`, `iglo.code provider install`) runs the official command from
  `packages/shared/src/vendorCliInstall.ts` for every driver that has one (Claude, Codex,
  Antigravity, OpenCode, GitHub Copilot, Kiro, Pi, Muse, fx) through `VendorCliInstallation`, streams its
  output (URL credentials masked) into `ProviderInstallState.command`/`output`, and links to the
  CLI it put on PATH. Upstream's managed downloads stay out: `AntigravityInstallation` and
  `CodexInstallation` only resolve a device binary (PATH `agy`/`codex`, or Binary path) and fall
  back to an earlier release's `tools/antigravity-acp` or `tools/codex` copy read-only, never
  downloading, updating, or deleting it; `providerInstallRemove`, `managedUpdate`, and the
  managed install phases are gone. Antigravity updates with `agy update`, managed-mode Codex
  through the device Codex's own maintenance. `ProviderInstanceRegistry` offers
  `setup.canInstall` for any vendor-installable driver whose CLI is missing and whose Binary path
  is default. `hydratePosixPath` always appends existing CLI folders (mise shims, nvm default,
  `~/.local/bin`, Homebrew) after the shell PATH, and the maintenance resolver follows a mise
  shim to a mise Node's npm global. ACP Registry agents keep upstream's registry downloads.
  Quota reads run `agy usage --json` with the session's sign-in environment instead of
  upstream's token copy in `usage-home`. For extra instances on Linux and macOS,
  `usage-home/.gemini/antigravity-cli` links to the profile's `antigravity-acp`; the default macOS
  instance keeps the real home for the login Keychain. The
  driver deletes upstream-era `usage-home` copies at startup. See 03_providers.md.
  `ProviderSetupSection.tsx` and the runtime text in `CodexSetupSection.tsx` keep the fork's own
  install state, shown as an "Installation" row with the vendor command and its output in upstream's
  settings layout. Upstream's `useProviderProgramActions` and `DownloadProgress` (managed downloads and
  updates) stay out. Upstream reads it from `providerRuntimeState` and `managedCodexStatus` in
  `client-runtime/providerInstall.ts`, which describe managed downloads and serve only its phone app here.
  Upstream's Node.js precheck in the driver's health check (`resolveNodeExecutable`, "requires
  Node.js") stays out: the browser helper runs on the server's own Bun interpreter.
  Upstream forces `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` for Google sign-in (#55951); the fork sets it
  for private profiles (including macOS, so extra instances do not collide on one Keychain entry)
  and for the default Linux profile when the user bus lacks Secret Service. On macOS the default
  instance stays in the Keychain. Upstream's mise-shim directories (`miseDirectories`) apply to the usage read.
- **The default Antigravity instance uses the device's own sign-in.** With a Google account it runs
  on `~/.gemini` with app folder `antigravity-cli` (`antigravityProfileDirectory`,
  `AntigravityProfilePaths.ts`), like the default Claude and Codex instances. Upstream always uses a
  private `providers/antigravity/<hash>` profile with `antigravity-acp`; the fork keeps that for
  extra instances and the other sign-in methods. So the readers in `provider/acp` take their app
  folder from `antigravityAppDirectory` or `antigravityProfileRoot`: replace any
  `"antigravity-acp"` path segment an upstream sync brings in. Resuming a thread from the old
  profile copies its conversation (`prepareAntigravityResume`), and `NativeChildWorkQuery` still
  reads the old profile first. Do not restore eager `authenticate`, `SSH_CONNECTION`, or unconditional
  file storage for the device profile on Linux. See 03_providers.md.
- **Antigravity text helpers use a disposable profile.** `makeAntigravityHelperProfile` links only the
  sign-in files, so Antigravity stays in every text generation picker, including the bot router.
  Upstream instead drops the provider when its profile has hooks, plugins, MCP servers or approvals
  (`isAntigravityTextGenerationAvailable`); keep that check and its `supportsTextGeneration` option out.
- **Antigravity quota warnings stay out of chat.** Keep the ACP `messageFailure` hook and
  `AntigravityTurnOutcome`'s check of the live warning's exact native step. Bun on macOS
  can refuse a read-only baseline on a closed WAL database. In that case, use the
  post-prompt index only to identify newer steps on buffered wakes. The last error alone
  can belong to an earlier prompt, and a planner can quote the same warning.
- **Limit recovery keeps confirmed readings.** `resolveLimit` holds a deadline or refill that a full
  reading confirmed for the failed run until a newer full reading or a login switch replaces it, so
  partial, stale and missing readings change nothing. A continuation refused with a reset more
  than 15 minutes ahead waits for that reset. Refusals with a nearer one, or none, count toward the
  2/5/15-minute backoff, because rate limits keep naming resets seconds ahead.
  After the last step the thread waits for a refill, or gives up if its provider has no usage readings,
  so a delegating parent hears the result.
- **Antigravity limits pool by account.** `agy usage` reports no account, so a successful quota read sets
  `credentialFingerprint` to a SHA-256 of the e-mail in the session's stored sign-in (extra
  instances on Linux and macOS: the profile's `antigravity-oauth-token`, never falling back to the
  Keychain; default macOS instance: `agy login --status` with fallback to the `gemini`/`antigravity`
  Keychain item read with `security`). The device profile takes the e-mail from `agy login --status` first. Only that field is read, nothing is copied or sent. Upstream pools by an
  `auth.email` read from its `usage-home` token copy (`readAccountEmail`, `clearUsage`,
  `pendingAccountClears` in `AntigravityProvider.ts`, #53053); that stays out, so keep the fork's
  `AntigravityProvider.ts`, `antigravityUsageLimits.ts`, and their tests on conflict.
  Treat `<0.5%` remaining (displayed as `0%` left) in `agy usage` as `100%` exhausted, wake
  refused `"waiting"` usage-limit threads when an applicable quota window rolls over or refills,
  and hide superseded empty `usageLimitContinuation` retries in timeline visibility and
  `ProjectionStore` paging counts.
- **Telemetry goes only to an endpoint the user sets.** Upstream's levels (Off, Minimal, Full; #56412)
  post to its own ingest and default to Minimal. Here `AnalyticsService.ts` resolves a locked
  `off` (`lockDetail` names `IGLO_CODE_POSTHOG_HOST`) whenever no endpoint is set, so Settings shows
  why and nothing is collected, and it posts PostHog `/batch/` payloads (`IGLO_CODE_POSTHOG_KEY`
  optional, level in `telemetryTier`) instead of upstream's `/v2/events`. Never bring back a default
  host. The web `cloud/publicConfig.ts` keeps the client's level but no relay tracing consent, and
  the Settings row links to the fork's own telemetry guide.
- **Per-thread usage.** Fork-only `thread_usage` MCP tool
  (`mcp/toolkits/usage`, `usage/ThreadUsageService.ts`,
  `contracts/threadUsage.ts`) reads token and context usage per thread and
  project from the v2 projections, including the context-growth ratio. Upstream
  declined usage in `thread_read` (#43671); keep it a separate tool. Thin
  hooks to preserve: the toolkit registration in `McpHttpServer.ts`, the Claude
  read-only allowlist entry, the presentation entry in
  `t3McpToolPresentation.ts`, the eval toolkit list in `evals/mcp-tool-use/run.ts`,
  and `endContextUsage` on provider turns (`contracts/orchestrationV2.ts`), which
  the ACP adapter fills at turn end, only from a report received during that
  turn, because it otherwise keeps only the session's latest context. The ACP
  adapter also calls `readTurnUsage` however a turn ends, where upstream reads it
  only for completed turns, so failed and stopped Antigravity turns keep their tokens.
- **Bot task cost report.** `apps/server/scripts/bot-task-usage.ts` sums
  `turnTokenUsage` per bot task. It shares `recordedTurnTotals` and
  `readFleetConnection` with the server.
- **Stuck work.** A turn that never starts or falls silent is stopped and retried once on the same
  model (`orchestration-v2/stuckWork.ts`, the watch in `ProviderSessionManager`,
  `RestartContinuation`). A bot's work that still stands still gets one owner card
  (`bots/StuckWork.ts`), also for usage limits and unreachable linked machines. Fork fields:
  `stallRetryOfRunId`, `unreachableSince`, `inputStreaming` on `turn_item.updated`. See
  [stuck-work.md](../../../.agent/knowledge/stuck-work.md).
- **Composer machine picker.** The machine chip sits beside the model picker
  ([ComposerMachinePicker.tsx](../../../apps/web/src/components/chat/ComposerMachinePicker.tsx)),
  not in the context strip under the composer: on a new thread it picks where the
  thread starts (the strip's old "Run on" control, `BranchToolbarEnvironmentSelector`,
  is deleted), and on a started thread choosing another machine starts the
  thread move at once, with no dialog. The thread details panel keeps its own
  machine row. Its width counts as fixed in `restingComposerControlsMeasurement.ts`.
  Upstream's `machineLocked` (a draft holding secured pasted keys) locks the chip as it
  locks upstream's toolbar picker: no retarget, add-to-machine or move.
- **Moving to a missing project.** On full-access links, the receiving server
  registers a missing Git project using its own clone location and layout.
  Match forks by origin so concurrent moves share one clone. If cloning
  fails the sender can retry with a complete bundle while keeping the
  source locked until import is resolved. Local-only repositories use a complete
  bundle directly. Seed the project root detached so the thread's worktree
  can keep its branch. A Git checkout in No project uses its own folder for matching
  and naming the project. Keep project selection for multiple matches
  and older fenced links.
- **No GitHub star prompt.** Upstream's "Enjoying T3 Code? Give us a star"
  popup (`apps/web/src/components/GitHubStarPrompt.*`, with its state in
  `client-runtime/githubStarPrompt`), its composer send hook
  in `useComposerSend.ts`, and the web `canvas-confetti` dependencies are
  removed and pruned in `fork-scope.ts`.
- **TypeScript on Bun only.** Repository tooling, including these sync helpers, is
  TypeScript run with Bun. The fork keeps no Python: imports drop upstream `.py`
  files and the identity check fails on any tracked one. Port a needed upstream
  script rather than restoring it.
- **Maintainer notes.** Fork-only: `.agent/` holds searchable maintainer notes and their `iglo.memory` vectors. Keep it, its `.gitattributes` entry, and the pointers to it in AGENTS.md and the sync-upstream skill.
- **No website.** Keep upstream's `apps/marketing` (the t3.codes site) and
  `apps/docs` (the Blume site publishing docs/user at t3.codes/docs) removed
  with its scripts, lockfile importer, and lint, knip, and gitignore entries.
- **Side-by-side runtime identity.** iglo.code and an installed T3 Code must run on
  one machine at once without reading each other's state at runtime, whatever
  the user's config. The one sanctioned crossing is the user-run
  `iglo.code import`: a one-time, refusal-first import of a stopped T3 Code
  home into a clean iglo.code home (`cli/importT3.ts`, renumbering T3 Code's
  migration ledger through
  `persistence/reconcileUpstreamMigrationLedger.ts`). It never opens the T3
  Code database directly — it works from a private staged copy and snapshots
  that, so nothing is written back — but after an import iglo.code does manage
  the old home's `worktrees` directory in place (recorded via
  `previousWorktreesDirectories`) and links its `scratch` folder to the old
  home's. The import depends on the migration divergence below:
  `FORK_ONLY_MIGRATIONS` in
  `persistence/reconcileUpstreamMigrationLedger.ts` lists every fork-only
  migration (`59_ScheduledTaskDelivery`, `60_ScheduleDispatchTargets`,
  `105_PeerLinkSessionBinding`, `177_WorkflowRunOriginProject`, `195_ShellLaunchOwners`) so the upstream id mapping is derived from
  `migrationManifest` by name. New upstream migrations need no change there,
  but any new or renumbered fork-only migration must be registered in
  `FORK_ONLY_MIGRATIONS` (prefer avoiding new interleaved fork-only
  migrations whenever possible). Id constants copied from upstream, such as
  `LONG_MIGRATION_IDS` and `LATEST_DEADLINE_BREAKING_MIGRATION_ID`, use fork ids:
  map each by migration name. Upstream checks the recorded history before
  migrating (`checkMigrationHistory` in `persistence/Migrations.ts`, also used by
  the update preflight); the fork maps old plugin ledgers (`ScheduleDispatchTargets`
  at 57 or 59) through `reconciledScheduleDispatchHistory` there so
  `runMigrations` can still run `reconcileScheduleDispatchMigration`. Every name that
  reaches disk, the environment, git, the network, or an agent stays renamed:

  | Upstream                                              | iglo.code                                                          |
  | ----------------------------------------------------- | ------------------------------------------------------------------ |
  | `t3` CLI binary, archive `t3-<ver>-<target>.tar.gz`   | `iglo.code`, `iglo.code-<ver>-<target>.tar.gz`                     |
  | `~/.t3`, worktree `.t3`                               | `~/.iglo.code`, worktree `.iglo.code`                              |
  | `T3CODE_*` and runtime `T3_*` variables               | `IGLO_CODE_*` (test-only mock-agent knobs such as `T3_ACP_*` stay) |
  | default port `3773`                                   | `4773`                                                             |
  | `com.t3tools.t3code.service`, `t3code.service`        | `code.iglo.service`, `iglo.code.service`                           |
  | `refs/t3/…`, `refs/t3code/…`                          | `refs/iglo.code/…`                                                 |
  | `t3code/moved/…` thread-move branches                 | `iglo.code/moved/…`                                                |
  | `t3_session`, `t3_dev_session_*` cookies              | `iglo_code_session`, `iglo_code_dev_session_*`                     |
  | `t3-code` / `t3_code` MCP server and client names     | `iglo-code`                                                        |
  | `t3.json` project file                                | `iglo.code.json` (`t3.json` is never read)                         |
  | `t3-resource-monitor`, `t3code-server` telemetry name | `iglo-code-resource-monitor`, `iglo-code-server`                   |
  | Linux `/proc/self/comm` `t3` (`bin.ts`)               | `iglo.code`                                                        |
  | macOS service log folder `~/Library/Logs/T3Code`      | `~/Library/Logs/iglo.code`                                         |

  Upstream adds new variables, paths, refs, and agent-facing names with every
  release, and many merge without conflicts. Run the identity check in [SKILL.md](SKILL.md#verify-the-result) after
  every import and rename what it reports; the table is the naming rule for new
  names too.

- **T3 Connect disabled.** The fork does not use T3 Connect, its relay, Clerk
  sign-in, or the hosted `app.t3.codes` client. Keep it unreachable: no settings
  entry, no `up` option, no relay connection at server start, no relay deploys.
  Imported Connect code may stay dormant; do not re-enable an entry point. The
  switch is `hasCloudPublicConfig = false` in the server's
  `cloud/hasCloudPublicConfig.ts` (re-exported by its `cloud/publicConfig.ts`) and the web
  `cloud/publicConfig.ts`, which read no env var or build define; keep upstream's
  relay/Clerk defines out of the Vite configs, and keep `infra/relay` (and the `infra/state-key` stack that guards its state), its catalog
  entries, and its patches removed. Tests that only cover dormant Connect, relay, Clerk,
  guest-link, and desktop-bridge paths are pruned in `fork-scope.ts` while their code stays;
  when upstream adds a test for such a path, add it there instead of fixing it. `iglo.code app`
  (`apps/server/src/cli/app.*`, which only activates a desktop app) and the Labs guest-links row
  (`GuestLinksRow` / `guest-links`) and the Sharing & access list of shared threads
  (`SharedThreadsSettings` / `shared-threads`) stay removed, and so does the desktop-only **Keep running in tray** row. Upstream's
  release helpers that the local release never runs (`aur-release`, `notify-discord-release`,
  `resolve-previous-release-tag`, and `publish-release` and `release-version` in `.github/scripts`) are pruned the same way.
- **Web-only access.** `iglo.code mcp url` reports the running server’s own endpoint and never suggests a Connect tunnel. Keep shared Home Screen widget storage and migrations for compatibility, but leave the phone widget tools off by default and omit the native placement guide.
- **No mobile app pairing link.** `iglo.code pair` and headless startup output
  (`cli/pair.ts`, `startupAccess.ts`) print the pairing URL, token, and a QR
  code of the pairing URL, never upstream's `App link: t3code://pair?…` line
  for the removed mobile app. Keep `buildPairingAppLink` out of
  `packages/shared/src/remote.ts`; `readPairingAppLink` may stay for imported
  dormant desktop code.
- **Local development.** The maintainer uses the local toolchain. Keep
  `.devcontainer/` and its numbered internals/operations docs removed, along with their
  configuration and documentation references. Upstream's pruned numbered docs
  (`docs/internals/00_*`, `docs/operations/00_*`) carry the fork's decisions; mobile,
  devcontainer, Connect-setup, and relay-observability docs stay removed.
  `apps/web`'s `dev` script passes `--bypass-lock`: Vite 8.4 refuses a second dev server
  per checkout, but isolated dev instances (`IGLO_CODE_DEV_INSTANCE`) and the source
  web-client regression run two at once.
  Keep the Linux terminal resize probe blocking on `read` so dash handles WINCH before the next keystroke.
- **Bun application runtime.** The server and first-party JavaScript helpers run
  on Bun. Preserve the minimum-version checks and align `.bun-version`,
  [bunRuntime.ts](../../../packages/shared/src/bunRuntime.ts), the server engine,
  dev setup, CI setup, and packaging when intentionally bumping Bun.
  Read the pin from the checkout; an upstream Node pin or older Bun pin must not
  downgrade it. Vite+/pnpm and their Node contributor toolchain remain separate
  from the installed application's runtime. Upstream's `packages/shared/src/nodeRuntime.ts`
  (helper Node lookup) is replaced by `resolveBunExecutable` in bunRuntime.ts and stays
  deleted; port its lookup fixes there (such as skipping PATH aliases of the standalone app).
- **Own packages skip the release-age limit.** Keep the versionless `@igloczek/astro-bun-adapter`,
  `astro-electron`, and `@iglo.tech/iglo.base` entries in `minimumReleaseAgeExclude`
  (`pnpm-workspace.yaml`) even while nothing depends on them, and keep
  `minimumReleaseAgeExcludePrune: false`, since pruning deletes them. Third-party packages keep pnpm's limit.
- **Standalone distribution.** Keep Bun executable archives and the packaged
  `runtime/bun` interpreter for helpers. Installed execution works without system
  Node, npm, or Bun. Preserve shared source/compiled self-invocation and service
  launch, update, checksum rejection, and rollback. The supported archive targets
  are macOS arm64, macOS x64 (Intel), Linux x64, and Linux arm64. Upstream excludes
  `darwin-x64`; keep the fork's installer and archive builder accepting it.
  The [release workflow](../../../.github/workflows/iglo-release.yml) publishes only
  `darwin-arm64` and `linux-x64`.
  Keep native assets, disk-backed SDK/browser dependencies, web assets, resource
  monitoring, and signing. Packaging remains available for manual use through
  [CLI staging](../../../scripts/lib/cli-stage.ts) and
  [manual release procedures](../../../docs/operations/03_release.md).
  In the compiled CLI `import.meta.dirname` is Bun's virtual `/$bunfs/root` and
  `createRequire(import.meta.url)` resolves from the working directory, so
  anything shipped beside the executable (resource monitor, client, disk-backed
  packages such as `ffi-rs`, and `onnxruntime-node` for the dictation cleanup worker
  in `speech/cleanup/CleanupTagger.ts`) resolves from `dirname(process.execPath)` or through
  `HostProcess.resolveHostModuleUrl`. The archive builder keeps only the target's ONNX
  binding (`pruneOnnxBindings` in `scripts/lib/cli-stage.ts`). `pruneCursorSdkBuilds` there keeps the Cursor SDK's
  `dist/bundled`, which Bun resolves; upstream's version keeps `dist/cjs` and deletes `bundled`. Recheck upstream imports for new
  `import.meta`-relative lookups; the archive smoke asserts the resource monitor runs. Server `*.raw.*`
  assets (`rawAsset.ts`) reach the executable through the pack's `__T3CODE_SERVER_ASSETS__` define, never
  from disk beside it; their fork edits (Bun spawns, `~/.iglo.code`, naming) live in the asset files.
- **Bun compatibility boundaries.** Retain working Node-compatible APIs and
  Effect services. Keep Bun PTY selection, SQLite boolean normalization, and
  supported stall diagnostics rather than restoring Node-only assumptions.
  Keep upstream's Node-only `cliCompileCache` removed: Bun has no `node:sea`, so
  importing it stops the CLI at startup, and Bun's `enableCompileCache` is a stub.
  Bun also lacks `module.findPackageJSON`: speech packages (lamejs,
  speech-rule-engine) resolve through `speech/packageJsonPath.ts`, and
  `localSynthesisWorker.ts` detects the compiled exe by `/$bunfs/` in `argv[1]`.
  Its Node SEA packaging (`binMain` chunk assets in `scripts/lib/cli-assets.ts`,
  `linux-arm64-sea.ts`) stays out too; `build-exe` produces one Bun AOT executable
  (`bun build --compile --aot --aot-allow-code-from-disk` with `--external` args from
  `cliAotExternalArgs()` so `ws` and disk-backed `createRequire` packages stay external while
  `ws-rpc` stays bundled). Both `build-exe` and the bundled `runtime/bun` use the stable
  `BUN_VERSION` pin. AOT cannot cross-compile and the AOT server crashes under Rosetta
  (`unable to mmap ExecutableHeap`), so each archive builds on its own hosted runner.
  Keep upstream's `--max-old-space-size` and its child-heap test out of
  [DocumentText](../../../apps/server/src/provider/DocumentText.ts): Bun ignores
  the flag and JSC options cannot cap the heap, so the worker's own limits bound it.
  Bun carries no `AsyncLocalStorage` store into module evaluation, so
  [WorkflowRuntime](../../../apps/server/src/workflows/WorkflowRuntime.ts) keeps its
  `evaluatingUnderBun` fallback for the load in progress; without it every
  `T3.workflow(…)` call in a definition file fails. Bun also lacks
  `node:module` `registerHooks`, so `WorkflowRuntime` reloads imported helpers
  under Bun through a `Bun.plugin` namespace, which also records local helpers it could not
  find (upstream does that in its Node hook) and never the entry file itself. Upstream's benchmarks (`scripts/metrics`: Node/V8-inspector server, web and
  mobile) stay removed: they build on the removed e2e scenarios and Playwright.
  Upstream's Node `--import` startup profiler (`scripts/profile-startup*.mjs`) stays removed too.
  Upstream's Linux `ProcessLauncher` (`process/ProcessLauncher.ts`, now Effect's
  `NodeChildProcessProxy`, with its `__process-launcher` dispatch in `bin.ts` and its
  `processRunner.test.ts` cases) stays removed and the server keeps `NonBlockingSpawner`: it works around libuv forking the
  whole Node server per spawn and hands pipes back over Node IPC; Bun spawns without that fork.
  Upstream code that asks the launcher for its PID (such as PortScanner's and ProviderProcesses' launcher-child checks)
  stays out with it: agent CLIs are direct children of the server here.
  Bun answers `undici` with a shim whose `Agent` is a stub and whose `fetch` ignores the
  dispatcher, so upstream's peer-name lookup gate (`peer/PeerNameLookup.ts`) is inert here: peer
  requests resolve through Bun's fetch, `makeFetch` closes nothing, and the tests that prove
  the gate skip under Bun. `__peer-name-lookup` still dispatches from `bin.ts`.
  Upstream's RPC frame batching (`rpcFrameSocket.ts`) extends `WebSocket` from `ws-rpc` here and is
  passed to the server in `rpcHttpServer.ts`. Upstream's `NodeWS` import is Bun's shim, and its
  `websocket` option in `server.ts` stays out.
  Upstream's zstd socket frames (#68660, `socketFrameCodec.ts`) call the zlib stream's private
  `_handle.writeSync` and `_writeState`. Bun 1.5 has both; recheck them on a Bun bump
  (`socketFrameCodec.test.ts` runs in Node, so prove it against a running server).
  Upstream's `NodePtyAdapter` and its node-pty tests stay pruned in `fork-scope.ts`; terminals
  spawn through `BunPtyAdapter`.
  Upstream's Node watcher `apps/server/scripts/dev.ts` (and its test) stays pruned in `fork-scope.ts`;
  the server's `dev` script is `bun --watch src/bin.ts`.
  Upstream's `AsarSafeFileSystem` (Electron `original-fs` recursive deletes) stays pruned in
  `fork-scope.ts`, along with its `layerFileSystem` wiring in `server.ts`; no Electron app ships here.
  Upstream's Windows-only `loopbackClaim.ts` (holding 127.0.0.1 against WSL forwarding) is pruned the
  same way with its `server.ts` wiring; no Windows server ships here.
  Vitest runs under Node. Tests that invoke the server CLI, including document extraction
  and worktree removal, provide `HostProcess.ExecutablePath` from `@t3tools/shared/testing/bunExecutable`.
  `worktreeRemoval.ts` also reads the error format Bun prints for an uncaught error in its worker
  (`error: …`, or a bare system error code); upstream matches only Node's.
  Keep mobile module and dependency scans out of the changed-file patch check.
  Executable bundling preserves one shared Effect context, leaves `ws` to Bun's
  compatibility module, and stages file-backed dependencies using the same
  [external-package boundary](../../../scripts/lib/cli-external-packages.ts).
  The server bundle takes upstream's `minify`, `charset: "ascii"` and `keepNames` in
  `apps/server/vite.config.ts`; upstream's SEA `exe` and `codeSplitting` options stay out.
  [Event-loop monitoring](../../../apps/server/src/observability/EventLoopMonitor.ts)
  uses Bun histogram lateness and accounts for macOS sleep; stub utilization
  counters cannot gate warnings. Keep it over upstream's JS timer lag tracker (#54844): Bun's
  histogram already records a stall that spans a reset, which Node's drops. Preserve focused runtime regression fixtures.
  Read [Bun runtime boundaries](../../../docs/internals/bun-runtime.md) when an
  import changes platform adapters; it records retained and inconclusive boundary decisions
  and the constraints behind the compatibility APIs.
- **Fork installation and updates.** Releases are GitHub Release assets on
  `iglo-tech/iglo.code`, built and published locally per
  [releases](../../../docs/operations/03_release.md). The fork publishes nothing to npm: drop imported npm launcher,
  `npx`/`bunx` install, and npm-based server update paths. Keep explicit mirror
  overrides and channel matching. Upstream's `install.sh` block that keeps a desktop app's newer `t3`
  command stays out, since no desktop app ships here. Server updates, service updates, install
  scripts, onboarding, and manual update commands must agree; none silently
  falls back to upstream. Sources are
  [release naming](../../../packages/shared/src/cliRelease.ts) and
  [the shared update action](../../../apps/web/src/components/ServerUpdateAction.tsx).
  With no desktop updater, the web client stands in for it: the sidebar update
  pill and Settings → About check the primary server's `server.release` on its
  own track (on mount, every few minutes, and on click), feed a newer release to
  Update everything as the servers' target, and offer Reload once the server
  runs ahead of the page. See [appRelease.ts](../../../apps/web/src/state/appRelease.ts);
  keep the web branches when upstream changes the desktop update UI.
  Keep the web sidebar's **Update when idle** alongside immediate Update. Both
  confirm the displayed targets even while provider discovery is pending. Late
  results must not expand the confirmed run. The tab waits for fresh replies
  from every confirmed host, including provider-only hosts. Each service checks again before launcher handoff. Older servers
  without this capability must never receive an unguarded deferred update.
  `UpdateEverythingDialog` also counts running agents (including bot workers,
  threads awaiting non-subagent background work such as local jobs, and
  unrepresented native subagents, excluding PR watches and quota-paused
  delegates) for provider-only machine rows filtered by the updating provider
  instances (including sibling instances sharing a driver). Its text only says they
  use those providers: only Codex holds its installation while running, so never
  claim they block the update. **Update when idle** also waits for queued and
  running local jobs, which a restart would kill.
  Update everything advances each host after its own providers finish. The
  bounded drain wait is upstream's (`drainTimeout`/`onTimeout` in
  ProviderInstallationGate); preserve the fork's blockedByActiveWork flag on its
  busy failure in providerMaintenanceRunner, which keeps a busy host out of server
  restarts and server-only retries.
  Before restarting a host, Update everything trusts the provider list each update
  request returned over the debounced provider push for that same update (matched
  by its `startedAt`), and shows an update that finished without proving its new
  version (`unchanged`) as "not verified", not failed. Keep the runner's verify
  messages naming the CLI path and the version it reports.
  Keep the macOS and Linux service launcher and server on the same fixed
  executable path, including trial and rollback. Preserve opt-in local Developer ID
  signing, report local recovery steps for unavailable SSH keychains, and
  protect the running assets during deferred installs. Keep macOS
  permission requests opt-in through the running service (`iglo.code service permissions`).
  Keep the macOS update audit and `--cleanup` review read-only, scoped to versioned paths.
  A disconnected request can leave an installer running. Keep the launcher
  handoff mutually exclusive with the runner's queued and active updates.
  Time out only the caller's wait. An older launcher can still accept or
  reject the request after that deadline, so keep listening for its decision.
  A UI update supersedes a deferred local install (`iglo.code update` that
  skipped the restart): the service launcher starts the trial from the running
  server instead of rejecting with "Service selection changed", and the commit
  clears `.restart-pending`. See `#selectUpdate` in
  [serviceLauncher.ts](../../../apps/server/src/serviceLauncher.ts).
  The update preflight ([servicePreflight.ts](../../../apps/server/src/cloud/servicePreflight.ts))
  asks the running launcher's executable for its version on Linux, because the unit names a fixed
  path, and compares it with fork versions (`FIRST_LAUNCHER_WITH_SAFE_ROLLBACK`), not upstream nightlies.
  Release links in the web client default to this repository
  (`DEFAULT_DESKTOP_RELEASE_REPOSITORY` in
  [desktopUpdate.logic.ts](../../../apps/web/src/components/desktopUpdate.logic.ts)).
- **Device and remote features.** Retain the Device panel, local/SSH device hosts,
  `expo-device-hub`, `agent-device`, provider helpers, Browser streams, and
  local and Tailscale connections. Device tool installation and execution
  use the supported Bun interpreter, including remote version checks; removing
  native T3 clients must not remove users' device-project support.
- **Tailscale devices join without pairing.** A browser on a device Tailscale
  says belongs to the same Tailscale user as the host signs in with the standard
  client scopes through `POST /api/auth/tailnet-session`
  ([TailnetTrust.ts](../../../apps/server/src/auth/TailnetTrust.ts)), which the
  web client tries before showing the pairing page. The `trustTailnetDevices`
  server setting (on by default, a switch in Sharing & access) turns it off, and
  a managed policy without remote clients refuses it. Pairing has one action:
  **Pair device** at the top of Sharing & access makes a link with the standard
  scopes in one click, also in the view of all environments, where it first asks
  which one to pair with (`usePairDevice`). Upstream's **Create link** dialog (label
  and scope picker) and the "Use in another app (MCP)" header button are removed,
  **Sign out all other clients** sits below the client table instead of the header,
  and the pairing page tells an unpaired browser where the button is. The switch is
  also the `tailnet` entry of the shared access settings (`accessSettings.ts`), and
  revoke texts add `tailnetDeviceReturnsWarning`.
- **One Connect action for machines.** Settings → Environments has a single
  **Connect** button ([ConnectMachines.tsx](../../../apps/web/src/components/settings/ConnectMachines.tsx),
  upstream's `LinkSeveralEnvironments.tsx`): tick reachable machines, or paste a
  **Pair device** link for one this app does not reach yet, which joins it
  (`connectPairing`) and then links it like the rest (minted code, both ways).
  Every map gesture (the plus, drops, details, link back) opens the same dialog.
  Upstream's **Add environment** button, the **Link** button and single
  `LinkEnvironmentDialog` (manual address and code, through-link codes),
  **Link several…** and the map's code-only drop notice are removed;
  `AddEnvironmentDialog` stays only for **Add route** and a linked thread's
  pairing fallback. Keep them out on sync.
- **No Wrapped.** Upstream's yearly story is removed whole: the `/wrapped` page and command, the sidebar
  gift, the palette entry, `server.getWrappedHistory` and the bundled rankings. Keep it out on sync.
- **No agent feedback.** Upstream lets agents file bug reports with the T3 team from the chat. Removed: the
  `feedback` MCP tool and CLI command, the approval card, the `agentFeedback` setting and capability, its
  prompt lines, `agentFeedback.answerRequest` and the `agent.feedback` event. Kept so existing data loads:
  both migrations, the `feedback_request` turn item schema (the timeline skips it), the retired prompt lines
  that `isT3RuntimeBlock` strips from replayed turns, and dropping `agentFeedback` from managed policies
  (`withRetiredSettings`). Codex's own `/feedback`, which uploads to OpenAI, stays.
- **Fleet page.** `/fleet` is fork-only: read-only health for every connected or linked
  machine. Its overview is a map of servers only, with no browser or route column
  (that stays in the Settings map): each card branches off one backbone from a
  Fleet node, and links are summarised as counts, with only troubled links
  named. Keep healthy hosts quiet, expire stale samples and retain bounded diagnostic
  history. Browser Refresh on Fleet adds one read-only check per available host.
  Ordinary sampling never launches the optional doctor. A job hitting a cgroup
  limit is distinct from system OOM. Each card counts the agent threads working on that machine
  (`HostHealthSnapshot.workingAgents`, added at read time in `hostHealth/workingAgents.ts`); an
  older peer omits it and the card then shows nothing, never 0. See [FleetMap.tsx](../../../apps/web/src/components/fleet/FleetMap.tsx).
- **Disk usage never queries network or FUSE mounts.** A `statfs` on an unreachable
  one blocks uninterruptibly and stops a laptop from suspending. Keep the shared
  mount tables in [localMounts.ts](../../../apps/server/src/resourceTelemetry/localMounts.ts)
  and never restore a bare `df` over all mounts on sync.
- **No host-pressure warnings in the sidebar.** Upstream's footer pill ("X is
  overloaded", with its dismissals in `client-runtime/hostPressureDismissals`) and
  the per-thread pressure icon are removed; load stays on the Fleet page and in
  thread details. The sidebar speaks up only when work on a reachable machine is
  stuck behind an unreachable one (a delegated task still working there, or a
  thread moving there) past a grace period: a red dot on the Fleet button. A
  machine that is simply off never raises it. See
  [unresponsiveMachines.ts](../../../apps/web/src/components/fleet/unresponsiveMachines.ts).
- **Private Linux desktops.** Keep [ThreadDesktops](../../../apps/server/src/desktop/ThreadDesktops.ts)
  scoped to a full-access run on its own environment. Only `thread_desktop` starts
  Sway and XWayland. Stream and control the result through Preview's existing
  authenticated WebSocket. Require terminal operation for native input. Keep
  native tabs out of Ardia. Leave host-level TailRemote, Serve routes and the
  shared X11 follower alone. Preserve startup recovery of marked desktop homes
  for dead owners in the same server state directory. A Linux runtime directory
  can contain live desktops from several servers.
- **Ardia browser pane.** Keep [ArdiaCli.ts](../../../apps/server/src/preview/ArdiaCli.ts)
  and the pinned CLI stream behind the server browser and preview tools. Each
  tab shares one minimized agent window per persistent Ardia profile, including unattended
  opens. Keep Linux desktops on the user's running browser even from SSH, and
  reserve Xvfb for headless servers. The managed Xvfb Ardia runs with
  `--ignore-gpu-blocklist` so WebGL works on Mesa llvmpipe (setup installs Mesa);
  without it DataDome sites such as allegro.pl block the browser. Never fake the
  fingerprint instead. Preserve apt, pacman and dnf setup and the
  verified server-home CLI fallback for Linux desktops and macOS. Surface disabled Ardia control on the affected host in Browser settings and preview tools. On macOS, `browser setup` turns control on once by quitting Ardia and setting `cliControl` in its session file (Ardia refuses that from its CLI and config); nothing re-enables it later. Pin the resolved desktop CLI across restarts. Only explicit browser setup may replace a missing or outdated pin. Preserve the reported default across restarts. No private partitions,
  Playwright launchers or Chrome downloads in the pane. Only HTML rendering
  uses the isolated Chrome installer and its separate render-setup command.
  Verify agent edits in the focused field before reporting success.
  Upstream's Playwright `ServerBrowserContexts.ts`, `PdfDocumentNavigation.ts` and its page scripts
  (`preview/*.raw.js` and `.raw.html`) are pruned in `fork-scope.ts`; the Ardia `ServerBrowser.ts` and `ServerBrowserPage.ts`
  keep their own scripts, so take ours when upstream edits those two.
  Upstream's browser data import (cookie import, its `BrowserCookieImport` policy and Group Policy
  name) stays removed (#149); drop that name from upstream's shipped-names list in
  `policyTemplates.test.ts`. Fork-only manageable settings go in `policy/fixtures/current.json`.
  Bound every Ardia CLI call by its caller's deadline and kill the client when it
  expires: Ardia holds a session's later commands behind one in flight, and Chromium
  answers `Page.navigate` only at commit. An agent navigate that misses its deadline
  stops the load; a human or restored one keeps loading, and status reports it as loading.
  Browser and system UI never reaches the stream and blocks the tab, so every pane tab
  registers an init script that hides passkeys, FedCM, digital credentials, PaymentRequest,
  File System Access pickers, EyeDropper, Web Share, screen sharing, Bluetooth/USB/serial/HID
  and `print()`, and sets
  Ardia's permission interceptor to deny (dialogs, file chooser and downloads stay off).
  Location is the exception: the pane grants it per origin in the profile's site settings,
  unless the user set that site explicitly. Ardia already cancels HTTP auth challenges.
  Popups and `target=_blank` pages become preview tabs through upstream's `openerTabId` contract
  and `popup` stream message. Ardia's app lists omit popup windows, so these tabs are attached,
  checked and closed by DevTools target, never by app tab id. Actions report `popups`,
  `blockedPopups` and `tabClosed`. `answerDialog` in `ServerBrowser.ts` ports upstream's
  `dialogId` check to Ardia. Ardia's permission interceptor needs an app tab id, so popups
  answer permission requests from an init script with the same policy as app tabs. For a
  user-activated HTTP(S) `window.open` with an opener, keep the native window and start its
  first navigation after installing the script. Never replay a sign-in URL. Other openings
  keep their native navigation. Surface the popup on its opener, including a pending dialog,
  observed permission requests and any gap in initial coverage, in the stream and agent tools.
  Answer a modal before resizing or streaming its tab. `agent-windows.json` also records
  popup targets, so the server's idle sweep or next tab closes popups left by a crashed server.
- **Agents treat the browser as the user's signed-in browser.** The injected
  "Visuals and preview" rules tell agents to open and read a URL behind a login
  in `preview_*` before claiming no access, and to read a tab the user already
  has open instead of opening a duplicate; the `preview_status`, `preview_open`,
  `preview_navigate` and `preview_snapshot` descriptions say the same in
  ToolSearch-findable words. `preview_status`, `preview_open`,
  `preview_snapshot` and `preview_close` carry
  `anthropic/alwaysLoad` (the hand-registered snapshot tool forwards
  `Tool.Meta` as `_meta` in
  [McpHttpServer.ts](../../../apps/server/src/mcp/McpHttpServer.ts)). The
  server browser reuses only the agent's own window. Other tabs in the thread
  can be inspected with a snapshot. Mutations require the caller's own tab.
  Tab-less status falls back to the user's tab when the remembered one is gone
  ([ServerBrowser.ts](../../../apps/server/src/preview/ServerBrowser.ts)). Keep
  all of this when importing upstream rewrites of that text or of `open`.
- **Peer links are two-way.** Upstream links one direction per sign-in; the fork
  makes one link serve both. After the forward sign-in, the linking environment
  mints its own one-time peer-link code and offers it over
  `/api/peer-links/reciprocal`, and the peer links back at the same access with
  the code the offer carried; **Forget** removes the link on both sides and ends
  both sessions when the peer answers. Every first-party caller
  sends `reciprocal: true` (there is no one-way opt-out; unset on the wire still
  means one way for older clients). Every link is full access:
  the access choice (picker, `--access`, the `environment_link` access
  parameter, and the access picker on the thread-move card in
  [HandoffRequestCard.tsx](../../../apps/web/src/components/chat/HandoffRequestCard.tsx))
  is removed and the server ignores any access a caller sends (the client
  RPC inputs keep an optional `access` that clients still send, because an older
  server requires it), while
  an accepted reciprocal offer and stored rows keep an older peer's lower access. Upstream's
  requests for more access on a linked machine (#58152) are left out for the same reason. The offered link-back addresses
  are MagicDNS names probed to answer as this server, even when Serve was
  published by `pair` rather than the service, and the CLI reads the
  running server's bind and port from its runtime state; that self-probe waits
  out a Serve certificate being issued (`TAILNET_NAME_PROBE_TIMEOUT` in
  [DirectEndpoints.ts](../../../apps/server/src/environment/DirectEndpoints.ts)).
  Links are re-checked: `PeerLinks.check` calls `/api/peer-links/origins` with the
  link's token on a timer (PeerLinkKeepAlive), from **Check now** (`peerLinks.check`
  RPC), `iglo.code environment check` and a re-link of a held machine, records or
  clears `last_error`, and trades both sides' current addresses. Devices follow links: the web client connects itself to every machine its
  connected machines link to, through the one-step link pairing
  ([LinkedEnvironmentsAutoConnect](../../../apps/web/src/components/LinkedEnvironmentsAutoConnect.tsx)),
  and drops the ones it joined that way when the link goes. Upstream's one-way pieces stay
  intact underneath, so reconcile at their boundaries rather than freezing:
  [PeerLinks.ts](../../../apps/server/src/peer/PeerLinks.ts) (offer, accept,
  teardown hop),
  [peerLinksHttp.ts](../../../apps/server/src/peer/peerLinksHttp.ts) and the
  `peerLinks` group with its `PeerLinkAuthenticated` middleware
  ([environmentHttp.ts](../../../packages/contracts/src/environmentHttp.ts)),
  [OwnLinkOrigins.ts](../../../apps/server/src/peer/OwnLinkOrigins.ts) (addresses
  a peer can reach back: tailnet entries only — plain-http and loopback are
  refused by the peer's own address rules — and `preferHttps`, which drops every
  non-loopback plain-http origin once an https one is known; PeerLinks applies it
  when offering, reading, storing and merging a link's addresses, and a check
  rewrites a stored row that still lists both), the `peerLinkReciprocal` capability,
  the `reciprocal` fields in
  [peerLink.ts](../../../packages/contracts/src/peerLink.ts) and the link
  request answer, and the results (`PeerLinkCreateResult`, `PeerLinkRemoveResult.remote`)
  in [rpc.ts](../../../packages/contracts/src/rpc.ts). Preserve the bindings that
  keep offers and teardowns honest — the declared id rides the OAuth
  registration as a bounded `software_version`, signed into the session
  (`peid` in [SessionStore.ts](../../../apps/server/src/auth/SessionStore.ts)
  through [McpOAuth.ts](../../../apps/server/src/auth/McpOAuth.ts) and
  [EnvironmentAuth.ts](../../../apps/server/src/auth/EnvironmentAuth.ts)), but
  it is only a claim: the accept path refuses to move an existing link row
  whatever address the offer carries, and each row's `peer_session_id` (migration 105) names the one session that may forget it — bound to the offering
  session on accept, and to the back-link session found via the spent grant's
  `pairing_grant_id` on the offering side. An impostor session therefore pays
  with its own revocation and cannot touch an existing row — but it can still
  register a new row under an id this side has not linked yet, since the id is
  its own claim; that is the trust boundary (you gave that machine a pairing
  code). The create result is flat with an
  optional `reciprocal` so mixed versions decode it, and unset `reciprocal` on
  the wire means one way. The accepting link passes `reciprocal: false` so
  offers never loop, a failed offer revokes its one-time code, and each teardown
  hop fires only when a row was removed, so the hops stop. Web: the outcome notices in
  [ConnectMachines.tsx](../../../apps/web/src/components/settings/ConnectMachines.tsx)
  and [LinkRequestCard.tsx](../../../apps/web/src/components/chat/LinkRequestCard.tsx),
  the answer field in
  [linkRequest.ts](../../../packages/client-runtime/src/linkRequest.ts), and the
  testkit's served peers with links
  ([PeerLinks.testkit.ts](../../../apps/server/src/peer/PeerLinks.testkit.ts)).
  Drop this entry wholesale once upstream ships its own two-way linking and the
  fork moves onto it.
- **Peer links keep themselves alive.** Upstream renews a link's 30-day session
  only when traffic crosses it, so an idle link expires. The fork pings each
  unexpired link it holds over MCP once a day (and at startup), which renews it
  on the peer and records the new expiry here:
  [PeerLinkKeepAlive.ts](../../../apps/server/src/peer/PeerLinkKeepAlive.ts) and
  `keepAlive` in
  [PeerMcpClient.ts](../../../apps/server/src/peer/PeerMcpClient.ts), wired in
  `server.ts` beside the other peer layers. Keep it when upstream changes link
  renewal, unless upstream adds its own keepalive or a setting that removes the
  idle expiry.
- **Provider skills and automation delivery.** Preserve fresh workspace-scoped
  skill discovery and explicit invocation availability in the composer; see
  [providerSkills.ts](../../../packages/client-runtime/src/providerSkills.ts).
  Recurring thread automations keep one outstanding automatic check through
  usage limits or paused queues, while explicit Run now requests remain distinct.
  Retain original queued prompts and truthful queued/dispatched delivery status:
  `lastDelivery` is no longer stored (the fork's `last_delivery` column is unused) but
  derived in `decodeRow` from upstream's live `last_run_queued` flag on a succeeded run,
  so it turns `dispatched` once the turn takes the message; the wire keeps both
  `lastDelivery` and upstream's `lastRunQueued`;
  see [recurring automations](../../../docs/user/project-settings.md#recurring-automations).
- **Run startup forks its event consumer lazily.** Upstream #55508 forks the provider event
  consumer with `startImmediately: true` inside `acquireUseRelease` in
  [RunExecutionService.ts](../../../apps/server/src/orchestration-v2/RunExecutionService.ts); that
  eager start let a stopped run's consumer reorder a promoted follow-up's events so the
  follow-up never completed (`ThreadStop.test.ts` "Force stop keeps only the session of a
  follow-up that was promoted"). The fork forks lazily and has the release also run the
  consumer's idempotent finalizers (`endPreviewActivity`, `eventSubscription.close`). Drop this
  when upstream fixes the reordering.
- **A limited provider's queue follows the user's pick.** Send now, queue resume and Continue
  move messages queued for a usage-limited provider to the other provider the user picked
  (`queuedRunsMovedOffLimit` in `Orchestrator.ts`, optional `modelSelection` on `queue.resume`
  and `queued-run.start`). Upstream refuses them until the limited provider itself continues.
- **Agent messages wait behind a held queue.** After Stop, a message an agent queues
  (MCP send, scheduled task) joins the held queue instead of running on the idle thread;
  only the user's own message releases it, and provider wakes still bypass it
  (`queueBlocker` in `Orchestrator.ts`). Upstream's
  [SteeringAndStop story](../../../apps/server/stories/SteeringAndStop.story.ts)
  expects the agent message to run; the fork's copy and `ThreadStop.test.ts` assert this.
- **Release versions.** Preserve the fork's [impact criteria](../../../docs/operations/03_release.md#choose-the-version)
  and [shared version calculation](../../../scripts/resolve-release-version.ts). Stable, nightly
  and preview all require an explicit bump from the fork's last stable version. Only an
  explicit owner request for that release permits a major bump. Breaking changes, including
  those retained from upstream, otherwise count as minor. The GitHub release title is the exact
  tag in both the local publisher and the recovery workflow.
- **Release-only CI.** The fork's only GitHub workflow is
  [iglo-release.yml](../../../.github/workflows/iglo-release.yml), which builds and publishes
  release archives only on manual dispatch. Keep tag pushes inert. The default is
  [local publishing](../../../docs/operations/03_release.md). The
  pruning helper deletes every other file in `.github/workflows` on each import (it keeps
  `iglo-*`), including upstream's `release.yml` and `ci.yml`. Checks run locally before pushing:
  `vp run check` (format, lint, type errors and Effect rules in one `effect-tsgo vp check` pass),
  `vp run i18n:check`, the smoke tests in
  [development checks](../../../docs/operations/00_development.md#pre-push-checks), and
  `vp run --filter t3 build`. Importing upstream is not a request to restore check CI.
  Keep vendored `.repos` out of the changed-file command arguments. Nightly reference updates can exceed the OS argument limit before the formatter applies its ignores.
  When upstream changes archive building, reconcile it into both `scripts/release-local.ts` and the recovery workflow.
  Its Linux jobs start with the SHA-pinned `lockyer-labs/github-actions-hacks` runner tuning
  (Docker hack off), and the resource monitor compiles in the background during install and the
  web build; keep both when reconciling.
  `scripts/verify` (`--changed` wraps `check:changed`, `--full` is the whole local gate) is
  fork-only; keep it when upstream changes the check scripts. Its time budget is in AGENTS.md. Keep the
  web browser project's own Vitest `groupOrder` and `layerFixtureDatabase` in server fixtures, which hold it there. `check:changed`
  caps its lint and type check step at half its step budget so knip and tests run beside it.
  `.github/scripts/ci-changes.cjs` stays because `vp run check:changed` uses it. Upstream's
  shared Vite task cache (`infra/task-cache`, `.task-cache.json`, and its root
  `vite.config.ts` hooks) targets upstream's own Cloudflare worker; keep it removed.
  Package `vite.config.ts` files that only cache `vp run test` are pruned too; keep the plain `test`
  script in each `package.json`, which upstream deletes.
  Upstream's e2e scenarios (`scripts/scenarios`, `scripts/e2e.config.ts`,
  `prove-scenario`, and the `e2e`/`@e2e-dev/*` dependencies) drive the iOS
  simulator alongside the web client; they stay removed with their docs.
- **Sidebar layout.** The sidebar has no top bar: no brand name, no Electron
  history arrows, no stage artwork, and no Version pill (the Appearance setting
  offers artwork or None; artwork still tints the send button). The floating
  sidebar toggle renders only while the sidebar is hidden; on phones the sheet's
  close button sits at the top of the rail. Upstream edits to
  `SidebarChromeHeader`, `SidebarBrandWidthProbe`, or the brand-measured minimum
  width do not come back; upstream's interface-font scaling of the minimum applies
  to the fork's 16.5rem minimum. The rest of the sidebar keeps these decisions:
  - **Project rail.** A 56px (`w-14`) Discord-style rail
    ([SidebarProjectSwitcher.tsx](../../../apps/web/src/components/sidebar/SidebarProjectSwitcher.tsx))
    replaces upstream's project filter combobox. The sidebar's default and minimum
    widths are upstream's plus the rail's 56px, so upstream tests that size the sidebar
    (`w-64`) take the fork's default (`w-78`) to keep upstream's list width. Click switches the scope,
    Shift-click toggles multi-selection, right-click opens the project menu.
    A linked task gets its own row when the selection excludes its parent.
    The
    edge pill is short for an unread finish, medium on hover, and tall when
    selected; the list has no scrollbar gutter so pills sit flush. A red count
    badges threads that need input or failed, and a blue dot marks running work
    ([resolveSidebarProjectActivity](../../../apps/web/src/components/Sidebar.logic.ts)).
    The rail dot and the boring-sidebar folder dot take the Working shelf's own answer
    (`isThreadWorking` from the partition's inbox tracker, exit grace included), never row
    status, so a parent waiting on subagents counts and the dots clear with the shelf. A
    collapsed thread-group heading shows upstream's most urgent row status, and falls back
    to Working from the same `isThreadWorking` answer when no row status applies.
    Buttons are tinted with the project icon's colour, not a grey fill; an image
    icon tints with its own dominant colour
    ([projectImageTint.ts](../../../apps/web/src/components/sidebar/projectImageTint.ts)).
    Projects settle off the rail after `sidebarProjectAutoSettleAfterDays` without
    activity (client setting, default 7) or by hand from the rail menu, until new
    activity; selected, pinned, needs-you and running projects stay, and an Archive
    button pinned below a divider at the rail's bottom lists the rest. The rail has no
    Add project button
    ([projectSettling.ts](../../../apps/web/src/components/sidebar/projectSettling.ts)).
    The rail ignores `sidebarProjectSortOrder`: pinned first, then latest activity, where
    agent runs count as well as the user's messages (`sortProjectsByLastActivity`). A
    **Needs you** button under All projects counts and lists, across every project, the
    rows the project badges count (`selectSidebarAttentionThreadKeys`). A No project whose
    environment has not reported its scratch root still merges into the one No project
    entry (`isScratchProjectOrDefault`).
    Upstream's combobox pieces (`ProjectComboboxRow.tsx`, `filterSidebarProjectScopeItems`,
    `reduceSidebarProjectScopeMenuState`) stay removed, and so does upstream's
    environment filter that lives in that menu (`SidebarEnvironmentFilter.tsx`,
    `sidebarExcludedEnvironmentIds`, `filterSidebarProjectScopeKeysByEnvironment`, and the
    `excludedEnvironmentIds` plumbing through the sidebar, drafts, project groups, and
    `chat.new`): the rail has no place for it.
    Upstream's active project filter button under the search field ("Show all projects")
    stays out too: the rail already shows the selection and clears it with All projects.
  - **New thread.** The header is the search field with a ghost pencil icon beside
    it, with no Add project or filter buttons (adding lives in the command palette). A
    one-project rail scope starts the thread there, preferring the open thread's
    environment member; All projects always opens the picker, even with one open
    project (upstream starts in that project). The button and the `chat.new`
    shortcut share `resolveNewThreadTarget`.
  - **Scheduled.** A collapsible Scheduled section below Working lists the scoped
    projects' scheduled tasks, soonest first; a row opens the task's own page
    (`/scheduled/$environmentId/$taskId`, `ScheduledTaskPage`) in the main pane with
    the editor inline, not a dialog. The section is one `scheduled-header` marker
    block that holds its own rows, so upstream changes to the sidebar markers or drag
    projection must keep it
    ([SidebarScheduledShelf.tsx](../../../apps/web/src/components/sidebar/SidebarScheduledShelf.tsx)).
  - **Views, not modals.** Usage is a normal page in the main pane like Fleet,
    not an `AppRouteModal`; only Settings stays a modal (`isAppModalPage`). The
    footer view buttons stay visible on every view, with the open one marked
    active, and there is no sidebar **Back** button: users leave a view by
    picking a thread, project, or another view, or with history back
    ([SidebarChrome.tsx](../../../apps/web/src/components/sidebar/SidebarChrome.tsx)).
- **Idle background work stops.** Background commands an agent left running stop
  after a set idle time (Settings > Threads, `idleBackgroundWorkStopAfterMinutes`),
  with inferred waits, pinned threads, and open parents exempt, and the chat
  offers **Turn it back on**
  ([IdleBackgroundWork.ts](../../../apps/server/src/orchestration-v2/IdleBackgroundWork.ts)).
  Upstream has no equivalent yet (its issue 35223); reconcile if it ships one.
- **Worktree cleanup saves work and clears agent leftovers.** In
  [storageCleanup.ts](../../../apps/server/src/storageCleanup.ts), the
  `save-changes` keep-when value ("Nothing, save changes first") commits a due
  worktree's edits and untracked files under `refs/iglo.code-saved/` and then
  force-removes it. Only age, settling and deletion save edits; the merged and
  unchanged rules, task folders, submodules and paused merges or rebases still
  keep them. A linked worktree no thread uses (upstream only reports these) whose
  repository is one of the server's projects is removed once its last Git
  activity passes that project's inactive retention, under the same keep-when
  rule, unless a detached HEAD holds commits on no branch. Fork defaults
  step 3 turns on `save-changes` with 2 inactive and 1 settled day.
- **Owned, resumable worktree creation.** The fork's `createWorktree` in
  [GitVcsDriverCore.ts](../../../apps/server/src/vcs/GitVcsDriverCore.ts) claims a
  new branch for its owner (`igloCodeOwner`/`igloCodeBaseCommit` branch config,
  `refs/iglo.code/worktree-owners/`) and can resume an interrupted creation at its
  recorded path. Keep that body when upstream restructures `createWorktree`; upstream
  #53503's per-branch creation lock wraps the whole call in the driver's
  `createWorktree` forwarder instead. A new worktree's folder name skips one that a removed
  worktree's saved HEAD still claims, checked where the fork picks the name. A worktree upstream prepares while the user types
  (`createWorktreeAhead`) is taken only after the branch is claimed, and never on a resume.
- **Stale untracked totals are dropped after the listing too.** Upstream #55967 skips
  untracked paths that vanished before the intent-to-add, so under Bun a Changes-totals
  listing that overlapped a removed root that came back succeeded with totals for the old
  tree. `readBranchChangeTotals` in `GitVcsDriverCore.ts` fails that listing when the roots
  generation moved (`keptSince` past the listing's generation), without a backoff. Keep it
  while the fork runs on Bun.
- **Status index refresh under `feature.manyFiles`.** `saveIndexRefresh` in
  `GitVcsDriverCore.ts` also passes `feature.manyFiles=false`, which upstream lacks. That
  setting overrides `core.untrackedCache=keep`, so while an index has no untracked cache, or
  one recorded for another path (a moved repository), each status read throws its refresh away
  and hashes stale files again. An ordinary repository that already has the cache does not
  show it. Drop it once upstream has a fix.
- **History swipe setting.** The fork carries upstream PR 28370's
  `historySwipeNavigation` setting (off by default). Drop the fork copy once
  upstream merges its own.
- **Mistral Vibe usage provider.** The fork carries upstream PR 23380's `mistral`
  usage provider (Mistral Vibe session stats and estimated cost in the Usage
  view), which upstream closed unmerged. Drop the fork copy once upstream
  merges its own; reconcile the reader, the driver/provider lists, and the web
  presentations together.
- **Streamed limits replace an external usage link.** A provider that publishes only a
  usage link (managed ChatGPT Codex, whose token the usage endpoint refuses) still
  streams `account/rateLimits/updated` during turns. Upstream drops those because the
  limits are `unsupported`; the fork lets them replace the link and keeps them across
  link-only health checks (`linkOnly` in `provider-core/src/server/usageLimits.ts`).
  `UsageLimitsPooled` does not render external usage link cards (the ChatGPT usage card
  is removed) or upstream's usage-access question. A reading whose later checks failed
  (`limits.stale`) dims its pooled card (`UsageLimitsPooled`) and limits card with "Stale since"
  (upstream added a per-account `UsageLimitLedger` in #54605 and reverted it in #55810), and
  `collectLimitNotices` also flags stale hub accounts.
- **Usage access is on by default and never asks.** Upstream asks before reading an
  agent's usage (the "Show agent usage?" question on Usage, the dialog in thread
  details, and a checkbox on Welcome). The fork never asks and removes that prompt
  surface: an instance without a `usageAccess` answer is read
  (`isProviderUsageAccessAllowed` in `contracts/providerInstance.ts`), `UsageSummary`
  no longer carries `accessRequests`, and the Welcome checkbox, Usage question, and
  thread-details dialog (`UsageAccessDialog`) are gone. Only an explicit `denied` from the "Show in Usage" switch
  stops reading. Keep this when upstream changes usage access. Since access starts
  allowed here, denying it is the common change, so `ClaudeDriver` publishes its snapshot through
  `hideDeniedWorkspace`: the managed snapshot keeps a workspace a later probe omits,
  so without it the organization read from Claude's sign-in file stays visible after
  the user denies access. `ProviderRegistry` also resyncs a carried-over instance whose
  published workspace changed, so the toggle reaches clients without waiting for a probe.

- **Provider setup through MCP and the CLI.** Agents check, install, update,
  and sign in providers with `provider_status`, `provider_install`,
  and `provider_sign_in`
  ([toolkits/provider](../../../apps/server/src/mcp/toolkits/provider/)), which
  take `environmentId` and so route to linked environments like the project
  tools. They call the same `ProviderInstallation`, `ProviderAuthService`,
  `ProviderMaintenanceRunner`, and `ProviderRegistry` services as the
  `provider.install.*` and `provider.auth.*` RPCs; changes need full access
  (`writesEnvironment`), the MCP counterpart of `providers:manage`, and sign-in
  hands back only URLs (without account hints such as `id_token_hint`), device
  codes, and non-secret codes. A step that is the user's decision, such as saving a login
  unencrypted (`plaintextStorage`), answers `needs: "settings"`. `provider_install` also enables or disables an
  instance and `provider_sign_in` signs out; agents cannot change the
  sign-in of the provider they run on. `iglo.code provider`
  ([cli/provider.ts](../../../apps/server/src/cli/provider.ts)) drives those
  tools over the server's MCP endpoint, as `iglo.code thread` does. Result
  schemas live in
  [contracts providerMcp.ts](../../../packages/contracts/src/providerMcp.ts).
  Upstream has no equivalent; if it adds its own, keep one set of tools.
- **Move a thread between projects.** Upstream ships the server side
  (`threads.moveWorkspace` in
  [ThreadWorkspaceService.ts](../../../apps/server/src/project/ThreadWorkspaceService.ts),
  internal `thread.workspace.move`, `threadWorkspaceMoves` capability); the fork keeps
  only that path. Its `thread.workspace.move` mutation in
  [Orchestrator.ts](../../../apps/server/src/orchestration-v2/Orchestrator.ts) also clears
  `linkedPullRequest` and the `pullRequests` array the UI reads first, beside upstream's
  branch fields. The fork keeps its own menu: a thread's context menu (sidebar row and
  chat header share one builder) offers **Move to project** with a destination submenu
  (project monogram icon and a short path, through `ContextMenuItem.monogram`), gated
  like upstream's item (no subagents, no pending handoff, `readCanMoveThreadWorkspace`);
  upstream's `move-workspace` menu item that opens its dialog is dropped so the menu
  carries one entry. Upstream's `ThreadWorkspaceDialog` stays for missing-folder
  recovery. The undo notice ("Moved") moves the thread back and restores a worktree
  thread's pin, branch, and pull request links through `thread.metadata.update`
  (which carries an optional wholesale-replace `pullRequests` field)
  ([useThreadActions.ts](../../../apps/web/src/hooks/useThreadActions.ts)). Keep the
  destinations builder and menu item in
  [threadActionMenu.logic.ts](../../../apps/web/src/components/threadActionMenu.logic.ts),
  the **Move a thread between projects** section in
  [thread-sidebar.md](../../../docs/user/thread-sidebar.md), and the focused tests beside
  each layer (runtimeLayer.test.ts, useThreadActions.undo.test.ts,
  threadActionMenu.logic.test.ts, commandPermissions.test.ts).
- **Per-project default machine.** The `projectDefaultEnvironments` client
  setting (logical project key → environment) picks the machine new threads in
  a grouped project start on. `createNewThreadHandler` in
  [useHandleNewThread.ts](../../../apps/web/src/hooks/useHandleNewThread.ts)
  retargets through
  [projectDefaultEnvironment.ts](../../../apps/web/src/lib/projectDefaultEnvironment.ts)
  and marks the draft's environment selection manual so load balancing leaves
  it alone; callers tied to one machine (add-to-machine, pull request handoff in
  the actions hook and the detail panel, opening a local folder, the clone
  toast, the command palette's add/clone/create project flows, branch or worktree options) bypass it with `exactEnvironment` or by
  passing workspace options. Scratch projects never take a default. A draft
  with text moved to a project from the draft headline follows the default too
  (`moveDraftToProject` with `followDefaultMachine`). The **Default machine** row lives in
  [ProjectSettingsPanel.tsx](../../../apps/web/src/components/settings/ProjectSettingsPanel.tsx).
  Upstream has no equivalent; keep it when importing new-thread changes.
- **Auxiliary thread compaction.** `threadCompactionModelSelection` is opt-in and project-scoped.
  [ThreadCheckpointService.ts](../../../apps/server/src/orchestration-v2/ThreadCheckpointService.ts)
  reads eligible activity and prepares a cited checkpoint using only the selected tool-free model.
  The quota worker schedules preparation alongside its regular sweep. The existing continuation
  owns retries, including workflow-owned continuations. Use the latest persisted root usage for
  the active native session and model to skip generation and rotation when its reported cache
  expiry is later than the effective retry time. `/compact` follows the same rule at turn start,
  whoever sent it: on a warm cache the thread's own provider compacts, unless it cannot compact
  natively or its usage limit is reached. A provider that reports no expiry gets one from the table in
  [promptCacheEstimate.ts](../../../apps/server/src/orchestration-v2/promptCacheEstimate.ts), counted
  from its last request at read time and never stored. Only `/compact` and idle compaction use the
  estimate; quota recovery, its checkpoints, restarted compactions and the when-you-return check
  still need a reported expiry. Decide from the expiry, never from
  `idleCompaction`, because context rotation sends that label in any cache state. When the limit
  refuses a native compaction, the quota worker repeats it once as a `limit-compact:` message that
  always takes the auxiliary model; a second failure gets the ordinary recovery. Claude verifies aliases and context-window suffixes
  with the scoped catalog and stores the result with the usage sample. Recheck at turn start, even
  with a saved checkpoint. Keep the original delegated brief and corrections, scoped approval
  history and recent result evidence independently of model notes. Count evidence as omitted
  only when its final source copy is missing or excerpted, including on incremental passes.
  Keep automated reports in source order with a separate excerpt budget. Never replay old reports
  as recent events or let a later summary erase the evidence for completed or reversed work.
  Reject unknown citations.
  Retry cold OpenCode generation on the same stateless endpoint. Back off transient failures
  on the failed chunk without moving the scheduled resume. Partial checkpoints retain validated
  chunks for the same source but only complete checkpoints cross into a native session. Keep
  immutable history validation separate from live PR, delegation, and queue status so turn start
  can refresh those details without paying for another summary. A fresh session requires source
  bounded item references and a timeline paging path for omitted user instructions, plus identifiers
  for all active delegated tasks. Manual generation runs outside the checkout lease. Keep the
  original native session available for rewinds until an ordinary prompt takes the checkpoint.
  Keep the original rewind target through baseline capture and prompt staging. Commit the
  replacement and pending delivery together immediately before invoking the adapter; upstream's
  `onPromptOffer` records only ordinary handoffs. Restore both
  if cancellation prevents invocation or the adapter confirms it dropped the prompt, while the
  attempt still owns the replacement.
  Accepted work, including non-compaction slash commands, can make a pending checkpoint stale.
  A provider wake-up only drains the original session, so like a slash command it runs there and
  never takes the checkpoint (`deferInline` in `ProviderTurnStartService.ts`).
  Manual and quota compaction after a dropped prompt should reuse the pending checkpoint. Make room
  for a retried correction by trimming older reports only when it fits with the recent tail.
  Preserve sender metadata in retry deltas. Keep intervening human corrections even when a
  newer request or automated report follows. Legacy message text cannot establish authorship.
  After an upgrade, rebuild source copies for pending manual and quota checkpoints before
  selecting missed requests for retry. Keep older formats out of incremental generation.
  After a blocked quota retry, the pending handoff and the original attachments wait for the same
  prompt. Preserve the checkpoint when delivery reselects history, including when a
  handoff body is stored separately from its marker. Providers must expose an enforced tool-free
  generation path, such as OpenCode 2's stateless endpoint, to appear in the picker.
  Require Codex to acknowledge isolated dynamic tools before sending history. Keep Pi tools,
  MCP and extensions off and Grok Build's SDK tool list empty. Scope citation aliases to the
  current prompt, restore real item IDs before fitting and saving, and log only fixed rejection
  codes and operational metadata. Keep the Labs benefit short and provider caveats in user docs.
  Checkpoints build their own history text, so apply what upstream adds to handoff messages
  (such as `pastedTextSources` and `attachedContext`) there too. Delivery looks attachments up by
  item ID, because a checkpoint can drop messages from the list `selectHistory` picks from.
  Skip auxiliary checkpoint preparation and rotation on `live: "retry"` backoff pauses, and defer
  session-scoped ACP `provider_thread.updated` emissions for uncommitted `ensureThread`
  replacements until `startTurn` so the turn-start fingerprint re-check sees the committed native
  session ID.
- **Context-ratio compaction and rotation.** `contextRotationRatio` (server
  setting, 0.5–0.95, default 0.78, null off; schema in
  [forkContextRotation.ts](../../../packages/contracts/src/forkContextRotation.ts),
  row in [ForkContextRotationRow.tsx](../../../apps/web/src/components/settings/ForkContextRotationRow.tsx))
  drives [ForkContextRotationService.ts](../../../apps/server/src/orchestration-v2/ForkContextRotationService.ts):
  after a run settles idle at or over that share of the provider-reported
  `maxTokens`, it writes a `system_notice` and sends `/compact` with a fixed
  per-run command id (sent even when the notice already exists, so a check cut
  off between the two still compacts). When the provider cannot compact, or
  refused that compaction (`ProviderCompactionUnsupportedError` or a failed
  compaction item; transient failures wait for the next settled run), it
  writes a `context-rotation` notice on the run instead. The `/compact` travels
  as an ordinary `idleCompaction: "beforeCacheExpires"` message, so older clients
  and linked environments decode it and the Orchestrator's idle busy check
  applies. Wait for the capture effect itself because failure emits no run
  update. Wait for any background copy so the turn can use it. Keep the v2
  command id separate from pre-fix receipts for skipped commands.
  In Orchestrator recheck the ratio and source run for the server's
  `context-compact:` message instead of requiring a warm cache or a token
  minimum. The `limit-compact:` message only needs the refused run to still be the latest.
  Keep the expiry check for ordinary idle compactions. The id is what
  `compactionReasonOf` in
  [userMessage.ts](../../../packages/client-runtime/src/userMessage.ts) maps to
  the fork's "near the context limit" labels. Its idle checks mirror
  `idleCompactionWindow` in
  [ForkContextRotation.ts](../../../apps/server/src/orchestration-v2/ForkContextRotation.ts)
  so upstream's function stays untouched, including the skip of unlisted
  threads. Unlike upstream's idle compaction, any pending native background work
  still blocks it, because a rotation replaces the session that runs that work. The thin hook in
  [ProviderTurnStartService.ts](../../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts)
  (`contextRotationRequested`) makes the next turn take upstream's
  fresh-native-session recovery path with its summary handoff. Upstream keeps
  compaction the provider's job and only decides when to send it (open PRs
  #45887, #47747); keep this as a separate trigger.
- **Provider-agnostic idle compaction that survives restarts.**
  [IdleCompaction.ts](../../../apps/server/src/orchestration-v2/IdleCompaction.ts)
  and [IdleCompactionService.ts](../../../apps/server/src/orchestration-v2/IdleCompactionService.ts)
  accept any driver in `driverCompactsNatively`
  ([ForkCompactionSupport.ts](../../../apps/server/src/orchestration-v2/ForkCompactionSupport.ts))
  that reports `promptCacheExpiresAt` or has an estimated cache lifetime of at least 30 minutes,
  instead of only `claudeAgent`, and
  `start()` re-arms waits from persisted usage through
  [ForkThreadRearm.ts](../../../apps/server/src/orchestration-v2/ForkThreadRearm.ts)
  (threads updated in the last two hours, at most 100, four at a time; the
  context-ratio check is awaited so the limit throttles its compactions). The
  only changes inside `idleCompactionWindow` are its driver check and the estimated expiry. Upstream PR #27926
  re-arms after restart too; prefer its mechanism when it lands and drop ours.
- **Live quota recovery.** Keep recovery tied to the failed run, with its original reset as a fallback. The host tracks provider and hub updates, polls waiting instances even without a browser lease, and projects the deadline and any owned snooze to linked clients. Preserve explicit cancellations, the refusal backoff and manual snoozes.
  Upstream's own early resume (#71079, in `UsageLimitRecoveryWorker`, `usageLimitRecovery.ts` and
  `orchestrationV2ThreadError.ts`) stays out: it does the same job a second way.
- **A refused usage-limit resume is called off.** When `message.dispatch` with
  `usageLimitContinuationOfRunId` is refused in
  [Orchestrator.ts](../../../apps/server/src/orchestration-v2/Orchestrator.ts), a
  snoozed thread or a pending runtime request re-arms it with a new request id
  (as upstream does), but a changed provider instance, archive or settle turns
  `autoResume` off once the reset has passed, so a held delegated task reports its
  outcome. Upstream instead re-arms on a provider change, and its `getLimitRecoveryCandidates`
  leaves a thread whose provider changed out of the sweep. The fork keeps a due, armed resume in,
  or the refusal that calls it off never runs. The overdue-arm limit
  comes from `USAGE_LIMIT_MAX_OVERDUE_ARM_MS` in shared `orchestrationV2ThreadError`.
- **Versioned fork server defaults.** `FORK_SERVER_DEFAULTS_STEPS` in
  [contracts forkSettingsDefaults.ts](../../../packages/contracts/src/forkSettingsDefaults.ts)
  holds iglo.code's server defaults (step 2 turns on `autoResumeLimitedThreads`,
  so limited threads always continue at their reset; step 4 sets `idleCompaction`
  to `beforeCacheExpires`; step 5 turns on the `threadGroupsEnabled` beta). Never edit or renumber a shipped step;
  append a higher version (the one exception: step 1 dropped `linkedEnvironmentsEnabled` once
  upstream removed that setting and made linked environments always on). The server wraps `ServerSettings.layer` with
  `withForkSettingsDefaults` from
  [forkSettingsDefaults.ts](../../../apps/server/src/forkSettingsDefaults.ts) in
  [server.ts](../../../apps/server/src/server.ts), which applies each pending
  step once through `updateSettings` and records it in
  `<stateDir>/fork-defaults-version` (the marker alone decides; deleting it
  re-applies every step). Locked managed-policy paths are skipped and a corrupt
  `settings.json` stays untouched. `DEFAULT_SERVER_SETTINGS`,
  [serverSettings.ts](../../../apps/server/src/serverSettings.ts), and the
  schema defaults stay upstream: `settings.json` is stored sparse against
  them and missing keys decode to them, so changing them would silently flip
  stored choices. Settings resets to the fork values instead:
  `DEFAULT_UNIFIED_SETTINGS` in
  [settings.ts](../../../packages/contracts/src/settings.ts) spreads
  `withForkServerDefaults(DEFAULT_SERVER_SETTINGS)`, and the workspace,
  automatic pull, and branch naming resets read it instead of hard-coded
  values. The inheritance popover still compares against upstream defaults,
  since it describes what the server stores. Preserve
  [forkSettingsDefaults.test.ts](../../../apps/server/src/forkSettingsDefaults.test.ts),
  which pins the Settings values to what the server applies.
  Legacy per-browser client settings have their own steps, `FORK_CLIENT_DEFAULTS_STEPS`
  in the same contracts file (step 1 queues follow-ups and step 2 disables image resizing).
  [clientPersistenceStorage.ts](../../../apps/web/src/clientPersistenceStorage.ts)
  applies pending steps once to the saved settings and records them in the
  `iglo-code:fork-client-defaults-version` localStorage key. Client settings
  are saved whole rather than sparse, so `DEFAULT_CLIENT_SETTINGS` does include
  the steps. Never edit or renumber a shipped step.
- **Fleet settings.** Preserve the independent [workerd service](../../../infra/fleet-settings/README.md)
  and [FleetSettings.ts](../../../apps/server/src/FleetSettings.ts). Enrolled servers import
  after applying fork defaults. Wait for central confirmation before publishing changes,
  except when tightening access. The stricter value wins on reconnect. Preserve
  the keybindings bridge (on a fleet host the default sync and the seed finish before `Keybindings.start` returns, because a seed after the first pull overwrites the fleet's shortcuts), settings write lock, provider metadata allowlist, host-scoped access
  and managed policy exclusions. Every server and client field needs a scope in
  [settingScopes.ts](../../../packages/contracts/src/settingScopes.ts), which the Fleet lists are
  derived from. When upstream adds a field, type checking fails until it has one: use `"shared"`
  unless it has a concrete reason to stay on one machine, and never share credentials, commands or
  access policy. Keep microphone identifiers scoped to the host. Hosts import only values that
  differ from the defaults. The first host wins a key, and a later host keeps its own replaced
  values in `fleet-replaced-settings.json`.
  Keep Vite sessions isolated from the installed fleet.
  Preserve the separate `Bots` SQLite Durable Object (v2), its shared version counter,
  and the host-authenticated `/v1/bots` and `/v1/cards` routes alongside `Fleet` (v1).
- **Server-backed client preferences.** Preserve `startClientPreferencesSync` in
  [useSettings.ts](../../../apps/web/src/hooks/useSettings.ts), the theme edit hook and
  [appInit.tsx](../../../apps/web/src/appInit.tsx). A server advertises support by sending
  `clientPreferences`, even when empty. Import non-default browser keys only into missing
  slots under the server write lock. Replace whole values per preference, including empty
  maps and explicit resets. Upstream combines patches still waiting to be saved: send the combined
  patch to the server, and lay waiting patches over preferences a server pushes meanwhile
  (`withQueuedClientSettingsPatches`). Read-only sessions keep edits in memory. Manage host accounts
  and access through the machine selector in Settings. Keep Fleet read-only.
- **No preference lives only in a browser.** Upstream keeps view options, filters, saved views,
  custom themes, folded sections and closed notices in `localStorage`. Here they are client
  preferences. [browserStorage.ts](../../../apps/web/src/browserStorage.ts) registers every key that
  remains and has no kind for a preference; its typed accessors and the
  `t3code/no-raw-browser-storage` rule reject anything else.
  [legacyBrowserPreferences.ts](../../../apps/web/src/legacyBrowserPreferences.ts) imports older
  copies once: a shared value wins, collections are merged, and a replaced value is kept under
  `iglo-code:replaced-preferences:v1`.
  [sharedPreferenceStores.ts](../../../apps/web/src/sharedPreferenceStores.ts) links the stores that
  keep a copy for the first paint. Opening a folder at startup is gone, since it would undo a
  fold made on another device. `expandedSections` and `dismissedNotices` are saved one entry at a
  time and merged per entry, in the client, the server and Fleet sync; never send the whole record.
  The sidebar project filter is shared too, so drop upstream's per-tab copy in `sessionStorage`.
- **The web client opens before the server answers.** Upstream waits for the session check and the
  server's descriptor. [remembered.ts](../../../apps/web/src/environments/primary/remembered.ts) keeps
  which server this origin last connected to, so the auth gate passes and the primary environment is
  listed from its caches at once. Keep the pairing and approval pages and token URLs waiting, and keep a
  wrong memory going through `discardRememberedPrimary`. See
  [09_connection-runtime.md](../../../docs/internals/09_connection-runtime.md).
- **A start shows the last chat before the app runs.** [lastView.ts](../../../apps/web/src/lastView.ts)
  saves the rendered `#root` and an inline script in `index.html` shows it in the `#last-view`
  frame, which `bootstrap.ts` gives a moment to paint. If upstream renames the composer, timeline row or sidebar
  row markers, update `LANDMARKS`, or the picture stays up until its time limit.
- **Startup JavaScript has a budget.** The web build fails when starting the app or opening a chat
  loads more than `STARTUP_JS_BUDGETS` in [vite.config.ts](../../../apps/web/vite.config.ts). After a
  sync, look for what upstream newly imports there before raising it. Clerk, the settings index and
  the desktop browser host load on demand here; upstream imports them statically.
  Don't add `codeSplitting.groups`: it turned 18 startup files into 100.
- **Bots v2.** Keep the Fleet-backed bots RPCs and worker tools alongside legacy bots.
  Keep cards, replies and card actions self-contained. Reject PR and issue references in visible card text before posting to Fleet, including for linked callers.
  Independent launches inherit the worker's bot ID, brief and memory path within the same project
  (match the canonical repository across links). Keep delegates, workflow steps and reviews internal.
  Older local launches recover ownership on their next turn. Give workers the memory repository
  and its relative search prefix separately, even for an absolute path saved on an existing bot.
  Preserve neutral replies, silent acknowledgements and the transactional card upgrade. Gate done
  on idle work, pending cards and independent router verification. Fall back to reply on verifier
  failure. Closing requires a verified completion for the latest request and no pending non-done
  cards other than legacy open automatic result replies (snoozed and explicit cards still block). Explicit
  `done` and `reply` posts dismiss legacy open automatic `result:*` reply cards on the same topic.
  Dashboard cards are explicit-only via `bot_card_post`: plain assistant text, progress updates,
  coordination turns, and acknowledgements stay inside the worker thread and never auto-post
  `result:*` reply cards. Keep the live `thread.created` listener in `BotResults.ts` that registers
  independent split workers only if absent so a late launch cannot reset an explicit closure or
  summary.
  Keep results self-contained in the dashboard. Explicit messages and answers go directly to threads. Preserve image-only and
  mixed messages in task and reply drafts. Claim chat uploads locally or relay images through signed
  peer uploads before closing a card. Keep image data out of Fleet. First intake names new
  bots and ambiguous intake uses a router model. A failed router sends nothing and returns its
  reason; never fall back to a new thread, which hides that routing is broken. Card actions read
  history without waking workers. Fleet owns cards and thread summaries.
  Keep the attention-only /bots inbox and /bots/$botId dashboard in apps/web, with the displayed open card pinned by ?card across inbox refreshes and reloads, the Dismissed header menu, shared thread snooze presets and the combined Snoozed shelf (Fleet retains the later status and wakes timed cards before version checks),
  forward-compatible bot read schemas in `packages/contracts/src/bots.ts` (unknown card kinds decode to `reply` while `PostInput` stays strict, and unreadable cards/items/enrichments/answers/bots/threads are isolated instead of failing the list) with a Reload recovery prompt in `BotDashboardPage` and clean query formatting when a stale web tab hits a schema decode error,
  inline Markdown in titles and item labels, full Markdown in descriptions, inline item comments and citations, and a single composer for sending replies and new tasks. Worker instructions, MCP and Fleet keep choices separate from standalone facts. Reject mixed posts before writing. Older cards keep their points under Additional context, with commented or cited points always visible. Preserve browser drafts per environment, session, bot and card, including unfinished edits and separate new tasks. Preserve native project, machine and model pickers, reversible card and archive actions, and sandboxed inline HTML.
  The default sidebar hides v2 workers and their descendants from the ordinary thread list, keeps legacy bot threads, and lists active bots in matching project folders as collapsible groups with inline rename, searchable open cards and read-only worker groups. Show live activity, quota pauses with local reset times and failures under the bot, including linked descendants. Match running delegates by the local or linked child references from the projection that counted them. Pending deliveries still carry notices but never displace independent provider activity. Exclude nested quota waits and delivery-only waits from active counts. On older servers, match parked linked work only when paired delegated task and turn-item IDs account for the scoped children. Keep ambiguous native work visible. Keep the admission reset on parked shells and prefer a visible future reset over an untimed interruption, even as earlier resets expire without a shell update. Preserve quota-held delegates, failed children still owed to the current parent run and launch ancestry for retained workers in trimmed shells and live updates. Read launch links and bot ownership from the sparse launch index. Settlement applies per worker, and a later successful run clears old child failures unless the child is still snoozed, recovery is armed or the current runs still await the result along the delegation chain. The Bots rail
  filters the list in place, exposes All Bots, and shows a working dot when bots are working with no open cards. Project rail icons and collapsed project folder headers reflect active bot work (without marking projects unread for completed workers) and keep bot worker timestamps in project recency and auto-settle. Worker titles and descendant notices open their own threads. Keep card links, the dashboard Threads menu and cross-environment search for hidden workers, children and archived threads. Archived routes offer unarchive before sending. Create bots on the dashboard,
  with no Bot switch in the thread composer.
- **Bot threads.** The legacy `thread_launch` bot flag sets `bot: { brief }` from the first
  message cut to `BOT_BRIEF_MAX_LENGTH`. Keep both legacy bots and Fleet workers in Default
  interaction mode, including on resume. Carry `botTask` through shells, links, delegation,
  schedules and handoffs so internal children inherit the restriction without acquiring a
  dashboard or brief. Persist the restriction with a linked schedule's creator. Repair older
  scheduled workers only with proof that the schedule created the thread. A binding alone
  can point to an ordinary conversation. Preserve approval and runtime ceilings. Check the effective mode against
  the caller's access before dispatch. Repair older bot lineages in the projection without
  replaying their runs. Keep provider-native Plan selections and switches disabled for bots.
  [ForkBotRuntimePolicy.ts](../../../apps/server/src/orchestration-v2/ForkBotRuntimePolicy.ts)
  decorates `RuntimePolicyV2` with `botInstructions` from
  [ForkBotInstructions.ts](../../../apps/server/src/orchestration-v2/ForkBotInstructions.ts), so
  every session of a bot, fresh, resumed, or compacted, carries them:
  `buildRuntimeInstructions` appends them for every prompt-delivered provider (ACP agents,
  OpenCode, Cursor, Muse), Claude appends them to its system prompt, Codex sends them as
  `t3_code_bot_NN` context entries (always the same key set, unused ones blank, under 16 KB;
  [botInstructions.ts](../../../packages/provider-core/src/server/botInstructions.ts)), and Pi
  reads them once from `IGLO_CODE_PI_BOT_INSTRUCTIONS` in its extension and deletes it from
  `process.env` (also when iglo.code's MCP is absent). Fx and Kiro take none, so a bot there runs
  as a plain thread. On upstream syncs keep these hooks in `runtimeInstructions.ts`,
  `CodexAdapter.ts`, `ClaudeAdapter.ts`, the Pi extension, and `runtimeLayer.ts`. Upstream's
  `isT3RuntimeBlock` (`orchestrationInstructions.ts`), which strips a runtime block an ACP agent
  replays after a follow-up, also accepts the fork's memory note and a trailing `<bot>` block. `thread_launch`
  and `create_threads` stamp `launchedByThreadId` with their caller (server-only:
  `withCreationProvenance` strips it from clients; forks drop it but stay bots, subagent children
  drop it and `bot`). Keep legacy `isBot` on the wire and in `ChatView.logic.ts`. Historical threads
  have no bot badge or bot-specific details panel. The legacy runtime replaced the C2 message router (#106), whose sidebar
  dialog, `router.open` keybinding, `fork.router.*` RPCs, ledger, and `iglo-code_router` tool are
  gone; a stale `forkRouterConfidenceThreshold` in settings.json is ignored, and startup drops the
  backfilled `router.open` default from keybindings.json (`RETIRED_DEFAULT_KEYBINDINGS` in
  [keybindings.ts](../../../apps/server/src/keybindings.ts)).
- **Captains (Labs, hidden).** Named "Captains", not "T3 Captains". A captain session never gets the
  `memory` capability, since its tool list (`captainTools.ts`) has no memory tools. Bot threads cannot
  become a captain or move to one: the bot instructions need tools a captain lacks, and the move would
  replace the lineage bots are found by (`canBeCaptain` on the server, `captainMenuState` and
  `captainsFor` in client-runtime). Moving a thread to a captain on an unlinked machine (#71131) opens
  `CaptainLinkDialog.tsx` on the fork's `ConnectMachinesDialog`, not upstream's `LinkEnvironmentDialog`,
  and its text says the link works both ways. The `t3-captain-claim` header keeps its name for peers.
- **Retired fork features.** Project consultation (`consult_project`, read-only threads, #98),
  agent roles and the user profile (#99), and the decision queue (#101) were removed. Nothing
  migrates their data: settings.json keys `forkRolesDirectory`, `forkUserProfilePath`,
  `agentDelegationMaxDepth`, `decisionQueueEnabled`, and `decisionQueueLimit`, and thread payload
  fields `agentRole`, `agentRoleChangedAt`, and `readOnly`, are ignored on decode, and an existing
  `fork_decisions` table stays in the database unread. Do not restore their hooks when an upstream
  sync touches the files they used.
- **Unprefixed tool names.** Every MCP tool upstream names `t3_*` (`Tool.make("t3_…")`
  under `apps/server/src/mcp/toolkits`) drops the prefix here (`t3_thread_read` →
  `thread_read`), so no tool name says "t3" and harnesses that namespace MCP tools by
  server do not double the prefix (`mcp__iglo-code__thread_read`, not
  `mcp__iglo-code__iglo-code_thread_read`). Upstream adds `t3_*` tools and mentions in
  tool descriptions, instructions, evals, docs, and tests with every release: strip the
  prefix (`check-fork-identity.ts` flags a prefixed `Tool.make`). Upstream's unprefixed
  tools (`preview_open`, `device_*`, `pull_request_*`, `delegate_task`, …) keep their
  names, and the MCP server itself stays `iglo-code`. In
  [t3McpToolPresentation.ts](../../../packages/shared/src/t3McpToolPresentation.ts)
  `canonicalT3McpToolName` keeps resolving the retired `t3_`, `iglo-code_`, and
  `iglo_code_` spellings so persisted transcripts render, `matchT3McpToolSuffix` serves
  the ACP and OpenCode matchers, and `McpToolExposure` strips those prefixes from
  `tool_search` queries. Names that only start with `t3_` stay: prompt tags (`t3_code_*`,
  `t3_context`), Codex context keys, metric names, `t3_relay`, `t3_fetch`, `t3_write_pty`.
  Linked environments must run the same names: a peer on an older build answers
  forwarded calls with "tool not found".
- **Who wrote a handed-off prompt.** Handoff history records `humanInput` (true, false, or missing in
  older handoffs) where upstream has `automatedPrompt`. Keep the one field: false means upstream's
  `automatedPrompt: true`, and a missing value may be the user's. `selectHistory` follows upstream's
  order on top of the fork's human-first picks (`ContextHandoffBudget.test.ts`).
- **Fields kept in settlement sweeps.** Upstream decodes sweep rows through the trimmed `SweepThread`
  in `ProjectionStore.ts` and drops every other field in SQL. The fork also reads `limitRecovery` and
  `backgroundWaits` there; keep them in that schema.
- **Recurring scheduled occurrences.** `ScheduledTaskService.runTask` skips a recurring
  fire while the bound thread still has this task's run queued or running, through one
  filtered `getProjectThreadRecords` read (`runScheduledTaskId` + `runStatuses`), instead
  of upstream's `queuedOccurrence`/`unfinishedOccurrence` helpers. Upstream fixes to that
  check land in the fork's lookup: a `fresh_session` task also waits while its previous
  run holds awaited background work (`backgroundWorkHoldsCompletion`), and upstream's
  steer-or-start `sendMode` (#52176) steers the first queued, unheld, non-slash copy found
  by that lookup (`steerQueuedRun`) and skips while the previous steer is unread
  (`hasUnreadSteer`, before the lookup, since a steered message leaves its own run).
- **Moving scheduled tasks.** The Settings editor, task page and MCP
  `move_scheduled_task` stage a paused task on the destination before deleting
  the source at its original revision. Only a confirmed delete permits activation.
  The source thread stays behind. The browser uses its own connections and MCP
  uses peer links. Gate scripts and webhook credentials require the editor.
- **Scheduled task models.** A bound task's runs use its thread's model, so
  `ScheduledTaskService` reports that model as `modelSelection` with `modelSource: "thread"`
  (one batched `getThreadModelSelections` read; stored `model_selection_json` only seeds
  new threads), and an upsert with `applyModelToThread: true` switches the bound thread
  (`thread.model-selection.set` or `provider.switch`) just before saving. MCP
  `schedule_task` takes `modelSelection`, checked like a `delegate_task` target, and sends
  that flag, but never switches the caller's own thread: another model defaults to new
  threads, and binding it is refused. `list_scheduled_tasks` returns `modelSelection` and
  `modelSource` (both optional, for older peers; a forwarded save whose result lacks
  `modelSource` fails as unapplied). The Settings form unlocks the bound picker when the
  server advertises `scheduledTaskBoundModels`. Upstream keeps bound pickers locked.
- **Built-in memory (`iglo.memory`).** Fork-only, under
  [apps/server/src/memory/](../../../apps/server/src/memory/). `MemoryService` runs the
  `iglo.memory` CLI (≥ 0.2.0, response version 3; never `--json`) for a thread's
  `worktreePath ?? workspaceRoot` or a project's root, with a 45 s timeout and a 1 MB stdout
  cap. It removes any ambient `OPENROUTER_API_KEY` and passes only iglo.code's key (`memory`
  settings, or the Cloud speech OpenRouter key with `keySource: "cloudSpeech"`); with none,
  the CLI reads its own credentials file. `MemoryBinaryResolver` picks `memory.binaryPath`,
  then the managed copy, then `PATH`. `MemoryInstallation` (modelled on upstream's managed `CodexInstallation`)
  installs the latest GitHub release of `iglo-tech/iglo.memory` (tag from the
  `releases/latest` redirect, SHA-256 from `SHA256SUMS`) into
  `<baseDir>/tools/iglo.memory/<version>/` behind an atomic `active.json`, after tar entry
  validation and a staged `--version` check; the previous version stays active until the new
  one passes. Only `darwin-arm64` (also under Rosetta) and `linux-x64` (glibc, AVX2) have
  builds; other hosts report `unsupported`. With `memory.managedInstall` on (the default) it
  installs on start, checks daily when `enableProviderUpdateChecks` is on, and applies updates
  (off, it never calls GitHub; dev servers, `devUrl` set, skip the start and daily runs while
  Install still works). Servers sharing a base dir adopt a completed release directory instead
  of replacing it and prune by the on-disk `active.json`;
  `memory.install` turns that setting on and `memory.remove` turns it off. A project is memory-enabled when `memory.enabled`, its
  `projectSettingsOverrides[id].memoryEnabled !== false` (kept when a patch entry omits it,
  like `providerInstances`; enabling a project stores `memoryEnabled: true` rather than deleting
  the key, and omitted and `true` mean the same), and `.agent/memory.json` exists at the memory
  root, the enclosing git root of the workspace (the CLI walks up to the nearest `.git`, so a
  subfolder project shares its repository's memory). An explicit `memory.binaryPath` that is
  missing fails instead of falling back to `PATH`. Contracts:
  the `memory` settings struct (its `openrouterApiKey` is a stored secret; `binaryPath` and
  `managedInstall` need `providers:manage`), `memory.*` RPCs in
  [memory.ts](../../../packages/contracts/src/memory.ts) (`memory.getStatus`,
  `memory.subscribeStatus`, `memory.initProject`, and `providers:manage`-guarded
  `memory.install`, `memory.update`, `memory.remove`, `memory.cancelInstall`), and the
  environment capability `memory`.
  `memory.getProjectStatus` reports whether a project's memory root has `.agent/memory.json`.
  The web client's Settings → Memory
  ([MemorySettingsPanel](../../../apps/web/src/components/settings/MemorySettingsPanel.tsx), route
  `/settings/memory`, single-environment like Providers and Tools) installs, updates, removes,
  and cancels the managed copy, edits the `memory` settings by patching only the changed keys
  (echoing `binaryPath` or `managedInstall` would demand `providers:manage`), and turns
  each project on or off ([useProjectMemory](../../../apps/web/src/components/settings/useProjectMemory.ts):
  enabling stores `memoryEnabled: true` and runs `memory.initProject` when the repository has
  no config, then names the files to commit). Its Other environments list sets a key on another
  environment only over this browser's own connection to it, never through a server or peer link.
  It saves through `useUpdateEnvironmentSettings`, so a project picked in the scope still writes
  the environment; its rows pass `savesToEnvironment` so `SettingsRow` does not lock them as
  "Select an environment" (rows that save through the picked scope, as on Providers, stay locked).
  The command palette offers Memory: settings / enable / disable for this project, reading the
  binary status once (`memory.getStatus`) rather than opening the status stream. The settings
  section label is a `Msg` with context, since the plain "Memory" key means RAM, which is why
  `SETTINGS_SECTION_LABELS` takes `string | Msg`. User guide: [memory.md](../../../docs/user/memory.md).
  Keep all of it through upstream syncs of `settings.ts`, `rpc.ts`, `ws.ts`, `server.ts`,
  `settingsSecrets.ts`, `serverSettings.ts`, `settingsSearch.ts`, `SettingsSidebarNav.tsx`,
  `settingsLayout.tsx`,
  `_chat.settings.tsx`, and `CommandPalette.tsx`.
  Agents reach it through four thread-scoped MCP tools in
  [toolkits/memory/](../../../apps/server/src/mcp/toolkits/memory/) (`memory_search`,
  `memory_get`, `memory_status`, `memory_prepare`; results trimmed to 8 KB). They are listed
  only when `hiddenUnlessMemory` (in `THREAD_ONLY`) sees the scope flags `memory` and
  `memoryProject`; `McpHttpServer` caches `memoryProject` per thread like `forgeOfThread` and
  clears it on `MemoryService.changes`. `ProviderSessionManager` adds the session capability
  `memory` through the shared gate in `memoryGate.ts` and replaces a reused credential when it
  flips. The gated text `T3_CODE_MEMORY_INSTRUCTIONS` (provider-core
  `orchestrationInstructions.ts`) reaches each driver only with that capability: Claude
  through `systemPrompt.append` and the SubagentStart hook (ToolSearch variant), Codex in the
  `t3_code_tools` context entry, ACP drivers through `t3AcpPromptWithInstructions`
  (`hasMemoryTools`, proxy variant for deferred-proxy), Grok Build through
  `CursorDeliveredInstructions` (`memory` in its `ToolAccess`, next to upstream's `device` and `browser`), OpenCode and GitHub Copilot through `t3OrchestrationSystemPrompt`, Pi through
  `IGLO_CODE_PI_MEMORY_INSTRUCTIONS`, and Muse through `buildRuntimeInstructions`. Keep these
  hooks when upstream rewrites those adapters or the instruction builders. Upstream's
  browser block (capability `preview`) rides beside memory in the same builders: the fork
  keeps `t3OrchestrationSystemPrompt(hasT3Mcp, capabilities)` taking the capability set and
  one tools object (`device`, `memory`, `browser`), not upstream's positional booleans.
- **Codex probe on a retired instance.** Upstream #52537 forks the Codex probe's process
  scope from the provider scope. A refresh can still probe an instance a settings change
  already closed, and a fork of a closed scope starts closed, so Codex was killed at spawn
  and the probe hung (the web regression's first provider refresh timed out).
  `probeCodexAppServerProvider` uses an independent scope and closes it directly when the
  provider scope is closed (`CodexProvider.test.ts` covers it). Keep this until upstream
  handles the retired case itself.
- **Tailscale only; no LAN or SSH client routes.** The server binds loopback only, and
  remote access is Tailscale Serve HTTPS. Upstream's `--lan`/`IGLO_CODE_LAN`,
  private-network listener, LAN address discovery
  ([startupAccess.ts](../../../apps/server/src/startupAccess.ts),
  [DirectEndpoints.ts](../../../apps/server/src/environment/DirectEndpoints.ts)), LAN route kind
  and SSH routes in `packages/client-runtime/src/connection`, and the web SSH connection UI and
  network-access toggle are removed; strip them again after each sync. Upstream's
  `PrivateNetworkListener`, which serves T3 Connect devices on private addresses while the bind
  stays loopback (`loopbackByDefault`), is pruned in `fork-scope.ts` with its wiring. The wire schema still
  accepts `lan` endpoints and clients ignore them. Upstream's plain-http machine links to private LAN
  addresses (#52416, `isLanAddress` and `preferEncrypted` in `PeerLinks.ts`, their tests and docs) stay
  out too: a peer address is https, loopback or a Tailscale name. Upstream's `ConnectionLifecycle` stories
  about an unproven plain-http address (re-reading its descriptor before a credential) are dropped, since
  HTTPS and loopback always keep their host; the others use loopback for the LAN address. `iglo.code up` offers Tailscale
  (`IGLO_CODE_TAILSCALE_SERVE`) instead of Local network, and `iglo.code pair` defaults to the
  Tailscale Serve URL (`--no-tailscale` for loopback). SSH device hosts stay.
- **Local job queue.** Fork-only: `apps/server/src/localJobs/` (`LocalJobRunner`,
  `LocalJobSandbox`, `LocalJobWakeReactor`) runs heavy commands that agents hand to
  `job_run` / `job` (`mcp/toolkits/jobs/`), one queue per server.
  Agents pass granular `memoryGb` and `cpuCores` (with legacy `profile` fallback).
  On Linux with a working `systemd-run --user` each job gets a transient scope under
  `app-iglocode-jobs-<hash>.slice` with proportional `CPUWeight` (so
  jobs can burst onto idle cores instead of hard per-job `CPUQuota` throttling), and
  `OOMPolicy=kill` where supported; an explicit host `cpuBudgetPercent` applies an
  aggregate runtime `CPUQuota` on the slice. No job has a memory or swap limit:
  `memoryGb` is an estimate that only decides when it starts, and a warm job counts by
  its measured use. `MemoryHigh` on the slice (the memory budget) pushes all jobs to
  swap together so the server and agents keep their RAM. It is lifted once swap is
  nearly full, because throttled jobs would stall without ever reaching the OOM killers.
  The Fleet memory card shows zswap, zram or macOS compressed memory only when the host
  reports it. Default queue limits scale to the machine (CPU-count concurrency, 75% RAM, 100% CPUs) across all hosts (advisory when without cgroups), with bounded
  starvation-free backfilling and live host CPU/RAM headroom admission after a
  warmup window when budgets are automatic. Finished jobs wake their thread
  through `message.dispatch` with a command notification. Active, queued, and
  wake-pending jobs also surface in `pendingBackgroundTasks`
  (`orchestrationV2PendingBackgroundWork.ts`, `ProjectionStore.ts`, `ShellStream.ts`,
  `ws.ts`) as awaited `background_task` entries so threads stay `waiting` in the UI,
  `thread_list`, and auto-settlement until the job wakes or is cancelled. Contracts live
  in `localJobs.ts`/`localJobsMcp.ts`, settings in `ServerSettings.localJobs`, the
  `localJobs` environment capability gates the peer reads on
  `/api/links/host-health/jobs[/log]`, and the Fleet host card/detail show the queue
  (`LocalJobsPanel.tsx`) as plain working and waiting counts: no slots, maximum or reserved
  memory, since the queue has no length limit. The orchestration instructions carry one bullet pointing
  heavy commands at `job_run`, which raised `agentContextBudget.json`.
  Keep all of it when upstream touches Fleet, host health, settings, or the MCP tool list.
- **Phone, desktop and hosted launch code.** Upstream speeds up launches in shared files for clients
  the fork does not ship: saved threads before the desktop's local server starts (#71179,
  `earlyDesktopStart.ts`, `environments/primary/auth.ts`), connecting while the hosted app loads (#71190,
  `startHostedConnection.ts`, `bootstrap.ts`, web `vite.config.ts`), and the phone's first thread
  (#71163, `syncThreadFirst`, `makeFirstFiberScheduler`, `letFibersGoFirst`) and `recentSearchesDismissed`. They stay out.
  So does the lookup of the resource monitor beside a desktop `app.asar` (#71230).
- **Whole-archive updates.** Upstream publishes patches so an update downloads only what changed
  (#71173). The fork's releases list none, so `cloud/releasePatch.ts` always falls back to the full
  archive, and `cli-patches.mjs` is pruned in `fork-scope.ts`.
- **Retry after a failed checkout hook.** The fork resumes a worktree setup from the step that failed,
  so upstream's retry by launch id (#70455, `checkoutIsTaken`, `failedCheckouts`) stays out.
