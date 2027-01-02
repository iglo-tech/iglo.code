// Upstream paths iglo.code removes outright. Shared by pruning and the filtered import.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Each pattern matches a path or a directory; `*` never crosses `/`.
export const REMOVED_PATHS = [
  // Native mobile apps (React Native and the Nitro UI trial port).
  "apps/mobile",
  "apps/mobile-nitro",
  ".github/scripts/asc-next-build-number.*",
  ".agents/skills/test-t3-mobile",
  "scripts/mobile-*",
  "scripts/export-android-icons.*",
  "scripts/legend-list-initial-reveal.*",
  "docs/internals/mobile-*",
  "docs/internals/*_mobile-*",
  ".github/scripts/mobile-*",
  "docs/internals/images/mobile-*",
  // Upstream multi-client parity rules and their review check; the fork ships only web.
  "docs/internals/18_client-parity.md",
  ".macroscope/check-run-agents/surface-parity.md",
  "docs/operations/mobile-*",
  "apps/web/public/.well-known/apple-app-site-association.json",
  "apps/web/public/.well-known/assetlinks.json",
  "docs/operations/android-notifications.md",
  "docs/user/mobile-notifications.md",
  "docs/user/home-screen-widgets.md",
  "oxlint-plugin-t3code/rules/no-mobile-*",
  "oxlint-plugin-t3code/rules/no-hermes-unsupported-apis.*",
  // Desktop app and its packaging.
  "apps/desktop",
  "apps/server/src/cli/app.*",
  ".devcontainer",
  "docs/internals/devcontainer.md",
  "docs/operations/*_devcontainer.md",
  "native/browser-secret",
  "native/apple-speech",
  "native/hyprland-snap-shot",
  "native/kde-snap-shot",
  "native/mac-modifier-pair",
  "assets/*/Assets.car",
  ".github/scripts/stage-preview-bundle.*",
  ".github/scripts/vercel-deployment-output.*",
  "scripts/lib/desktop-external-packages.ts",
  "scripts/lib/update-manifest.ts",
  "scripts/lib/windows-jsign.*",
  "scripts/lib/windows-tar.*",
  "scripts/build-desktop-artifact.*",
  "scripts/lib/build-target-arch.*",
  "scripts/merge-update-manifests.*",
  "scripts/merge-release-update-manifests.*",
  "scripts/mock-update-server.*",
  "scripts/sign-macos.*",
  "scripts/verify-windows-desktop-artifact.*",
  "scripts/linux-after-pack.*",
  "scripts/macos-after-pack.*",
  "scripts/lib/mac-update-assets.*",
  "scripts/linux-glibc.*",
  "scripts/smoke-desktop-app.*",
  "packaging/aur",
  "docs/internals/linux-snap-shot.md",
  "docs/user/snap-shot.md",
  "docs/user/browser-import.md",
  "docs/user/default-browser.md",
  "docs/user/custom-frontends.md",
  // Upstream diagram of desktop, phone and T3 Connect clients.
  "docs/user/images/how-it-works.svg",
  // Check CI, npm publishing, and the Node compile and task caches.
  ".github/actions",
  ".github/scripts/check-nightly-release.*",
  ".github/scripts/co-author-credit.*",
  ".github/scripts/cli-patches.*",
  ".github/scripts/fork-archives.*",
  ".github/scripts/ghostty-binaries.*",
  ".github/scripts/mirror-play-apk.*",
  ".github/scripts/relay-state-output.*",
  ".github/scripts/thread-transfer-report.*",
  ".github/scripts/pr-limits.*",
  ".github/scripts/test-delta.*",
  ".github/scripts/set-mobile-version.*",
  ".github/scripts/set-release-version.*",
  ".github/scripts/workflow-credentials.test.*",
  "apps/web/scripts/verify-eager-chunks.ts",
  // Rebuilds the zstd decoder from sources in the removed mobile app; the built wasm stays.
  "apps/web/scripts/build-zstd-wasm.sh",
  "scripts/build-npm-launcher.*",
  "scripts/npm-launcher",
  "scripts/install.ps1",
  "scripts/prepare-server-compile-cache.*",
  "scripts/lib/server-compile-cache.*",
  "scripts/lib/compile-cache.*",
  "scripts/test-cached.*",
  "scripts/lib/cached-tests.*",
  // Package configs that only cache `vp run test`; the fork keeps the plain package.json scripts.
  "evals/vite.config.ts",
  "scripts/vite.config.ts",
  "oxlint-plugin-t3code/vite.config.ts",
  "packages/contracts/vite.config.ts",
  "packages/effect-acp/vite.config.ts",
  "packages/provider-acp/vite.config.ts",
  "packages/provider-fx/vite.config.ts",
  "packages/provider-kiro/vite.config.ts",
  "packages/provider-muse/vite.config.ts",
  "packages/provider-pi/vite.config.ts",
  "packages/provider-testing/vite.config.ts",
  "packages/source-control-tanstack-source/vite.config.ts",
  "packages/provider-copilot/vite.config.ts",
  "packages/provider-core/vite.config.ts",
  "packages/provider-cursor/vite.config.ts",
  "packages/provider-opencode/vite.config.ts",
  "packages/shared/vite.config.ts",
  "packages/source-control-github/vite.config.ts",
  "packages/source-control-gitlab/vite.config.ts",
  "packages/effect-codex-app-server/vite.config.ts",
  "packages/issue-tracker-jira/vite.config.ts",
  "packages/issue-tracker-linear/vite.config.ts",
  "packages/provider-acp-registry/vite.config.ts",
  "packages/secret-provider-core/vite.config.ts",
  "packages/secret-provider-onepassword/vite.config.ts",
  "packages/source-control-azure-devops/vite.config.ts",
  "packages/source-control-bitbucket-data-center/vite.config.ts",
  "packages/source-control-bitbucket/vite.config.ts",
  "packages/source-control-core/vite.config.ts",
  "packages/source-control-cursor-origin/vite.config.ts",
  "packages/source-control-forgejo/vite.config.ts",
  "packages/source-control-gitcafe/vite.config.ts",
  "packages/ssh/vite.config.ts",
  "packages/tailscale/vite.config.ts",
  // Tests of the Playwright page helpers; the fork's ServerBrowserPage.ts drives Ardia.
  "apps/server/src/preview/ServerBrowserPage.test.ts",
  // Node SEA CLI packaging (compile cache, embedded chunk assets, linux-arm64 injection); the fork builds with Bun.
  "apps/server/src/cliCompileCache.*",
  "scripts/lib/linux-arm64-sea.*",
  "scripts/lib/cli-assets.*",
  // SEA entry dispatcher; the fork dispatches workers from bin.ts.
  "apps/server/src/binMain.ts",
  // Node/V8-inspector server benchmark; the fork's server runs on Bun.
  "scripts/server-metrics*",
  // Node --import startup profiler (T3CODE_STARTUP_PROFILE_DIR); the fork starts on Bun.
  "scripts/profile-startup.mjs",
  "scripts/profile-startup-modules.mjs",
  // Upstream benchmarks build on the removed e2e scenarios (scripts/scenarios) and Playwright.
  "scripts/metrics",
  // Node-only spawn helper (fd passing over IPC) for libuv fork stalls; Bun spawns without forking.
  "apps/server/src/process-launcher.ts",
  "apps/server/src/process/ProcessLauncher.ts",
  "apps/server/src/process/processLauncherWorker.ts",
  // Electron-only recursive-delete workaround for .asar files; the fork ships no Electron app.
  "apps/server/src/AsarSafeFileSystem.*",
  // Windows-only loopback claim against WSL forwarding; the fork ships no Windows server.
  "apps/server/src/loopbackClaim.*",
  // Upstream's LAN listener for T3 Connect devices; the fork binds loopback only.
  "apps/server/src/environment/PrivateNetworkListener.*",
  // node-pty adapter and tests; the fork's server spawns terminals through BunPtyAdapter.
  "apps/server/src/terminal/NodePtyAdapter.*",
  "apps/server/src/terminal/nodePty*.test.ts",
  // Playwright browser contexts and their page scripts; the fork's pane drives Ardia (ArdiaCli.ts).
  "apps/server/src/preview/ServerBrowserContexts.ts",
  "apps/server/src/preview/ServerBrowserContexts.test.ts",
  "apps/server/src/preview/PdfDocumentNavigation.ts",
  "apps/server/src/preview/*.raw.html",
  "apps/server/src/preview/*.raw.js",
  // Node --watch replacement for the dev server; the fork runs `bun --watch src/bin.ts`.
  "apps/server/scripts/dev.*",
  // Upstream's e2e scenarios drive the mobile simulator as well as the web client.
  "scripts/scenarios",
  "scripts/e2e.config.*",
  "scripts/prove-scenario.*",
  "docs/operations/scenarios.md",
  // Website, hosted services, and upstream's agent setup.
  "apps/marketing",
  // Hosted user-guide site (t3.codes/docs); the fork serves docs/user from the repo.
  "apps/docs",
  // T3 Connect token manager tests; T3 Connect is disabled in the fork.
  "apps/server/src/cloud/CliTokenManager.test.ts",
  ".agents/skills/launch-video",
  "infra/relay",
  "patches/@alchemy.run__test@*.patch",
  "patches/alchemy@*.patch",
  "infra/task-cache",
  // Status page of T3 Connect (status.t3.codes).
  "infra/status",
  // KMS key stack for the relay and task-cache Alchemy state; both stacks are removed.
  "infra/state-key",
  "scripts/lib/sharded-tests.*",
  "docs/user/t3-connect-troubleshooting.md",
  "docs/user/guest-links.md",
  "docs/operations/relay-observability.md",
  "docs/operations/*_relay-observability.md",
  "docs/operations/*_connect-setup.md",
  // Mobile app pairing row and npm release lookup for removed clients and npm installs.
  "apps/web/src/components/settings/MobileAppSettingsRow.tsx",
  "apps/web/src/state/npmRelease.ts",
  "apps/server/src/cloud/npmRelease.ts",
  "apps/server/src/cloud/npmRelease.test.ts",
  ".cursor/rules/cursor-cloud.mdc",
  // Upstream's logo; the fork draws IgloCodeIcon.
  "apps/web/src/components/T3Wordmark.tsx",
  "apps/web/src/components/t3WordmarkPath.ts",
  // Upstream's yearly Wrapped story, which ranks people against T3 Code users.
  "apps/web/src/components/wrapped",
  "apps/web/src/routes/wrapped.tsx",
  "apps/web/src/state/wrapped*",
  "apps/server/src/wrapped",
  "packages/client-runtime/src/state/wrapped*",
  "packages/contracts/src/wrapped.ts",
  "packages/shared/src/wrapped*",
  "scripts/generate-mobile-wrapped.*",
  // Agent feedback, which files bug reports from the chat with the T3 team.
  "apps/server/src/feedback",
  "apps/server/src/cli/feedback.ts",
  "apps/server/src/mcp/toolkits/feedback",
  "apps/web/src/components/chat/FeedbackRequestCard.tsx",
  "packages/client-runtime/src/feedbackRequest.ts",
  "evals/mcp-tool-use/cases/agent-feedback.ndjson",
  // Old project filter combobox row replaced by Discord project switcher rail.
  "apps/web/src/components/ProjectComboboxRow.tsx",
  "apps/web/src/components/sidebar/SidebarProjectScopeMenu.tsx",
  "apps/web/src/components/sidebar/SidebarEnvironmentFilter.tsx",
  // Native markdown autolink parsing for the removed mobile client.
  "packages/shared/src/markdownNativeAutolinks.*",
  "packages/shared/src/markdownProseFileLinks.*",
  // Dialog that asks before reading usage; the fork reads it without asking.
  "apps/web/src/components/usage/UsageAccessDialog.*",
  // Sidebar host-pressure pill dismissals; the fork shows load on the Fleet page.
  "packages/client-runtime/src/hostPressureDismissals.*",
  "apps/web/src/components/sidebar/SidebarHostPressureWarning.*",
  // Terminal input, thread title and model option helpers shared only by the native mobile apps.
  "packages/client-runtime/src/mobileTerminalInput.*",
  "packages/client-runtime/src/mobileThreadTitle.*",
  "packages/client-runtime/src/modelOptionMemory.*",
  // Row dragging, SF Symbols and link storage shared only by the native mobile apps.
  "packages/client-runtime/src/groupedRowDrag.*",
  "packages/client-runtime/src/machineSymbols.*",
  "packages/client-runtime/src/colorPicker.*",
  "packages/client-runtime/src/createdPairingLinks.*",
  // ZIP tree and image cache key helpers shared only by the native mobile apps.
  "packages/client-runtime/src/zip/zipTree.*",
  "packages/client-runtime/src/state/assetImageCacheKey.*",
  // The composer machine picker replaced the branch toolbar's "Run on" selector.
  "apps/web/src/components/BranchToolbarEnvironmentSelector.*",
  // Upstream GitHub star nag popup removed in iglo.code.
  "apps/web/src/components/GitHubStarPrompt.*",
  "packages/client-runtime/src/githubStarPrompt.*",
  "packages/client-runtime/src/appStore.*",
  "packages/client-runtime/src/appCommit.*",
  // Fake GitHub dev host built on the removed metrics fixtures and e2e scenarios.
  "scripts/dev-fake-github.*",
  // Patches for the removed e2e scenarios and Playwright browser.
  "patches/@e2e-dev__core@*.patch",
  "patches/playwright-core@*.patch",
  // Typings patch for the mobile app's GB18030 TextDecoder polyfill.
  "patches/@exodus__bytes@*.patch",
  // Upstream release helpers for its Discord announcement and CI tag lookup; the fork has its own release workflow.
  "scripts/notify-discord-release.*",
  "scripts/resolve-previous-release-tag.*",
  "scripts/aur-release.*",
  ".github/scripts/publish-release.*",
  ".github/scripts/release-version.*",
  // Tests of code that stays dormant here: T3 Connect, relay, Clerk, guest links, and desktop-only
  // paths. The code is still wired in (it is unreachable at runtime), so only its tests are pruned.
  "apps/server/src/cloud/CloudLink.test.ts",
  "apps/server/src/cloud/CloudLink.lifecycle.test.ts",
  "apps/server/src/cloud/ConnectReachability.test.ts",
  "apps/server/src/cloud/ManagedEndpointRuntime.test.ts",
  "apps/server/src/cloud/RelayClientLedger.test.ts",
  "apps/server/src/cloud/http.test.ts",
  "apps/server/src/cloud/managedTunnelStartup.test.ts",
  "apps/server/src/cloud/relayResponse.test.ts",
  "apps/server/src/cloud/traceRelayRequest.test.ts",
  "apps/server/src/cli/connect.test.ts",
  "apps/server/src/desktopUpdate/DesktopAppUpdate.test.ts",
  "apps/server/src/guest/*.test.ts",
  "apps/server/src/orchestration-v2/GuestShare.test.ts",
  "apps/server/src/preview/DesktopBrowserChannel.*",
  "apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.test.ts",
  "apps/server/src/relay/AgentAwarenessRelay.test.ts",
  "apps/web/src/browser/ElectronBrowserHost.*test.tsx",
  "apps/web/src/browser/desktopTabLifetime.test.ts",
  "apps/web/src/browser/hostedBrowserWebviewStyle.test.ts",
  "apps/web/src/cloud/linkEnvironment.test.ts",
  "packages/client-runtime/src/cloudLink.test.ts",
  "apps/web/src/cloud/managedAuth.test.ts",
  "apps/web/src/cloud/publicConfig.test.ts",
  // Desktop app custom-frontend loader (Vite plugin and its test).
  "apps/web/vite/desktopFrontend.ts",
  "apps/web/src/desktopFrontend.test.ts",
  "apps/web/src/cloud/useCloudLinkController.*test.tsx",
  "apps/web/src/components/clerk/*.test.ts",
  "apps/web/src/components/desktop/*.test.ts",
  "apps/web/src/components/desktop/*.test.tsx",
  "apps/web/src/components/guest/*.test.ts",
  "apps/web/src/components/guest/*.test.tsx",
  "apps/web/src/connection/desktopLocal.test.ts",
  "apps/web/src/desktopAppActivation.test.ts",
  "packages/client-runtime/src/relay/*.test.ts",
  "packages/client-runtime/src/state/guestShare.*",
  "apps/web/src/components/settings/SharedThreadsSettings.tsx",
  "packages/contracts/src/guestShare.test.ts",
  "packages/shared/src/relayAuth.test.ts",
  "packages/shared/src/relayJwt.test.ts",
  "packages/shared/src/relayUrl.test.ts",
  "packages/shared/src/connectAuth.test.ts",
  "packages/shared/src/desktopAppControl.test.ts",
  "packages/shared/src/desktopBootstrapToken.test.ts",
  "packages/shared/src/desktopReadinessProof.test.ts",
];

export const mobileDependency = (name: string) =>
  /^(?:@(?:expo|expo-google-fonts|react-native[^/]*|react-navigation)\/|@formatjs\/intl-|nitro-(?:ui|hermes|mmkv|networking)(?:[-@>]|$)|@clerk\/expo(?:[-@]|$)|expo(?:[-@>]|$)|babel-preset-expo(?:@|$)|react-native(?:[-@>]|$)|uniwind(?:@|$))/.test(
    name,
  );

// Web sign-in still imports @clerk/electron; the server uses @napi-rs/keyring and tldts
// (MCP server icons). The Bun runtime uses its own PTY; node-pty only served the Node adapter.
export const desktopDependency = (name: string) =>
  /^(?:electron(?:[-@>]|$)|@electron\/asar(?:@|$)|@electron\/osx-sign(?:@|$)|@clerk\/electron-passkeys(?:@|$)|@crowecawcaw\/xa11y(?:@|$)|@electron-webauthn\/|objc-js(?:@|$)|(?:@types\/)?plist(?:@|$)|dbus-next(?:[@>]|$)|node-abi(?:[@:]|$)|app-builder-lib(?:@|$)|node-pty(?:[@:]|$))/.test(
    name,
  );

const removedPatch = (fileName: string) => {
  const name = fileName.replaceAll("__", "/").replaceAll("%2F", "/");
  return mobileDependency(name) || desktopDependency(name);
};

const componentPattern = (component: string) =>
  new RegExp(`^${component.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);

const PATTERNS = REMOVED_PATHS.map((pattern) => pattern.split("/").map(componentPattern));

// The fork's tooling is TypeScript on Bun; vendored references keep their own sources.
const isPython = (path: string) => path.endsWith(".py") && !path.startsWith(".repos/");

export const isRemoved = (path: string) => {
  const parts = path.split("/");
  // Checks run locally; the fork keeps only its own iglo-* workflows (the release build).
  if (parts[0] === ".github" && parts[1] === "workflows" && parts.length > 2) {
    return !parts[2]!.startsWith("iglo-");
  }
  if (parts.length === 2 && parts[0] === "patches" && parts[1]!.endsWith(".patch")) {
    return removedPatch(parts[1]!);
  }
  return (
    isPython(path) ||
    PATTERNS.some(
      (wanted) =>
        parts.length >= wanted.length && wanted.every((rx, index) => rx.test(parts[index]!)),
    )
  );
};

const lstat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

/** Expands one REMOVED_PATHS pattern under root without following symlinks. */
const expand = (root: string, pattern: string) => {
  let matches = [""];
  for (const component of pattern.split("/")) {
    const rx = componentPattern(component);
    matches = matches.flatMap((dir) => {
      if (dir && !lstat(NodePath.join(root, dir))?.isDirectory()) return [];
      if (!component.includes("*")) {
        const path = dir ? `${dir}/${component}` : component;
        return lstat(NodePath.join(root, path)) ? [path] : [];
      }
      const stat = lstat(NodePath.join(root, dir));
      if (!stat?.isDirectory()) return [];
      return NodeFS.readdirSync(NodePath.join(root, dir))
        .filter((name) => rx.test(name))
        .toSorted()
        .map((name) => (dir ? `${dir}/${name}` : name));
    });
  }
  return matches;
};

const trackedPython = (root: string) => {
  if (!lstat(NodePath.join(root, ".git"))) return [];
  const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", "*.py"], { cwd: root });
  return listed.stdout.toString().split("\0").filter(isPython);
};

export const createWorkspace = (root: string) => {
  const changed: string[] = [];
  const remove = (path: string) => {
    const target = NodePath.join(root, path);
    const stat = lstat(target);
    if (!stat) return;
    if (stat.isDirectory()) NodeFS.rmSync(target, { recursive: true });
    else NodeFS.unlinkSync(target);
    changed.push(path);
  };
  const edit = (path: string, transform: (text: string) => string) => {
    const target = NodePath.join(root, path);
    if (!lstat(target)?.isFile()) return;
    const before = NodeFS.readFileSync(target, "utf8");
    const after = transform(before);
    if (after !== before) {
      NodeFS.writeFileSync(target, after);
      changed.push(path);
    }
  };
  return { changed, remove, edit };
};

/** Deletes every removed path present under root. */
export const removeScope = (root: string, remove: (path: string) => void) => {
  if (lstat(NodePath.join(root, ".github/workflows"))?.isSymbolicLink()) {
    remove(".github/workflows");
  }
  for (const pattern of REMOVED_PATHS) for (const path of expand(root, pattern)) remove(path);
  for (const dir of [".github/workflows", "patches"]) {
    if (!lstat(NodePath.join(root, dir))?.isDirectory()) continue;
    for (const name of NodeFS.readdirSync(NodePath.join(root, dir)).toSorted()) {
      if (isRemoved(`${dir}/${name}`)) remove(`${dir}/${name}`);
    }
  }
  for (const path of trackedPython(root)) remove(path);
};

/** JSON edits keep the file untouched unless the parsed value changed. */
export const editJson = (text: string, transform: (data: any) => void) => {
  const data = JSON.parse(text);
  transform(data);
  return JSON.stringify(data) === JSON.stringify(JSON.parse(text))
    ? text
    : `${JSON.stringify(data, null, 2)}\n`;
};

/** End of input, even under the m flag. */
export const END = "(?![\\s\\S])";
