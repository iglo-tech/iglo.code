// oxlint-disable effecttsgo/node-builtin-import -- The service launcher starts before the CLI runtime.
import * as NodeFS from "node:fs";

/**
 * Every ACP agent spawns `iglo.code acp-mcp-bridge` while opening its session, and terminal-fallback
 * agents run `iglo.code acp-mcp-call` per tool call, so their startup sits on first-message latency.
 * They and Codex's managed-token helper dispatch before the full CLI module graph (seconds
 * of evaluation) loads; everything else defers to the real CLI in ./binCli.ts.
 */
import { MINIMUM_BUN_VERSION, isSupportedBunVersion } from "@t3tools/shared/bunRuntime";
import { isEntrypoint } from "./entrypoint.ts";

function ignoreOutputError(): void {}

if (
  isEntrypoint({
    moduleUrl: import.meta.url,
    entryPath: process.argv[1],
    runtimeMain: import.meta.main,
  })
) {
  if (!isSupportedBunVersion(process.versions.bun)) {
    process.stderr.write(
      `iglo.code requires Bun ${MINIMUM_BUN_VERSION} or newer. Run this CLI with Bun.\n`,
    );
    process.exit(1);
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- The bootstrap runs before the CLI runtime.
  if (process.platform === "linux") {
    // Write /proc/self/comm instead of setting process.title so /proc/self/cmdline and
    // `ps -ww -o args=` keep the full command line for SSH tunnel checks and monitors.
    try {
      NodeFS.writeFileSync("/proc/self/comm", "iglo.code");
    } catch {}
  }

  // Logs go to stdout and stderr, which may be a closed launcher pipe or a log file on a full
  // disk. A failed write surfaces as an unhandled stream error that crashes the process and
  // skips shutdown, so drop the line instead.
  process.stdout.on("error", ignoreOutputError);
  process.stderr.on("error", ignoreOutputError);

  const command = process.argv[2];
  // The launcher owns shutdown until its child exits, so it bypasses the Effect CLI runtime.
  // A service unit passes nothing or the launcher's own flags; help and anything else go
  // through the full CLI.
  const launcher =
    command === "__service-launcher" ? await import("./cli/serviceLauncher.ts") : undefined;
  const launcherOptions = launcher?.parseServiceLauncherArgs(process.argv.slice(3));
  if (command === "__service-permissions") {
    const { permissionRequest } = await import("./servicePermissions.ts");
    const permission = permissionRequest(process.argv[3]);
    const home = process.env.IGLO_CODE_HOME;
    if (
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Bootstrap runs outside Effect.
      process.platform !== "darwin" ||
      !home ||
      !permission ||
      NodeFS.realpathSync(home + "/runtime/launcher/iglo.code") !== process.execPath
    )
      throw new Error("Run iglo.code service permissions from the installed CLI.");
    const { promptForPermissions } = await import("./macPermissions.ts");
    process.stdout.write(promptForPermissions(permission, home));
  } else if (launcher && process.argv[3] === "--check-version") {
    process.stdout.write(launcher.launcherVersion);
  } else if (launcher !== undefined && launcherOptions !== undefined) {
    await launcher.runServiceLauncherCli(launcherOptions);
  } else {
    await runCliCommand(command);
  }
}

async function runCliCommand(command: string | undefined) {
  if (process.argv.length === 3 && (command === "--version" || command === "-v")) {
    // SSH setup probes the installed version; it needs neither the socket guards nor Effect.
    const { printCliVersion } = await import("./cliVersion.ts");
    printCliVersion();
    return;
  }
  // Guard sockets before either dispatch path can load outbound-capable modules.
  // Fast paths such as the Cursor SDK worker never reach runCli, so they need these here too.
  const { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } =
    await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  if (command === "__remove-worktree-contents") {
    const { removeWorktreeContents } = await import("./vcs/worktreeContentsWorker.ts");
    await removeWorktreeContents(process.argv[3]!, process.argv[4]!, Number(process.argv[5]));
  } else if (command === "__remove-rebuildable-folders") {
    const { removeRebuildableFolders } = await import("./vcs/worktreeContentsWorker.ts");
    const { text } = await import("node:stream/consumers");
    // A worktree can hold more folders than fit in a Windows command line.
    removeRebuildableFolders(JSON.parse(await text(process.stdin)) as string[]);
  } else if (command === "__document-text") {
    const { extractOfficeText } = await import("./provider/officeText.ts");
    try {
      process.stdout.write(await extractOfficeText(process.argv[3]!, process.argv[4]!));
    } catch (error) {
      if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
        throw error;
      }
      // Exit 2 identifies document rejections; OS and process failures remain retryable.
      process.exitCode = 2;
    }
  } else if (command === "__managed-chatgpt-token") {
    const { runManagedChatGptTokenCli } = await import("./cli/managedChatGptToken.ts");
    await runManagedChatGptTokenCli(process.argv.slice(3));
  } else if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    await runAcpMcpCliFastPath(command, process.argv.slice(3));
  } else if (command === "__shell-open") {
    const { runWindowsShellOpenWorker } = await import("./process/windowsShellOpenWorker.ts");
    runWindowsShellOpenWorker();
  } else if (command === "__peer-name-lookup") {
    const { runPeerNameLookupWorker } = await import("./peer/peerNameLookupWorker.ts");
    runPeerNameLookupWorker();
  } else if (command === "__speech-worker") {
    const mode = process.argv[3];
    if (mode === "synthesis") {
      const { runLocalSynthesisWorker } = await import("./speech/localSynthesisWorker.ts");
      await runLocalSynthesisWorker();
      return;
    }
    if (mode !== "discover" && mode !== "model") throw new Error("Unknown speech worker mode.");
    const { runNativeSpeechWorker } = await import("./speech/native.ts");
    await runNativeSpeechWorker(mode, process.argv[4]);
  } else if (command === "__cursor-sdk-worker") {
    const [NodeServices, { runCursorSdkWorker }] = await Promise.all([
      import("@effect/platform-node/NodeServices"),
      import("@t3tools/provider-cursor/server/worker"),
    ]);
    await runCursorSdkWorker(NodeServices.layer);
  } else {
    // Windows desktop launches without stdin; attach before reading, except on fast paths using pipes.
    const { attachConsoleStdin } = await import("./cli/consoleStdin.ts");
    attachConsoleStdin();
    const importStart = performance.now();
    const { runCli } = await import("./binCli.ts");
    if (process.env.IGLO_CODE_STARTUP_PROFILE_DIR) {
      performance.measure("server.import.binCli", { start: importStart });
    }
    runCli();
  }
}
