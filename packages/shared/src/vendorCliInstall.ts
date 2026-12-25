/**
 * The vendors' own install commands, exactly as their docs give them. iglo.code runs these and
 * the clients show them, so both read this one table. Each puts its CLI where the vendor's method
 * normally does (outside the iglo.code home); iglo.code then finds it like a manual install.
 * None needs sudo. `windows` is null where the vendor publishes no Windows installer.
 */
const VENDOR_CLI_INSTALL_COMMANDS = {
  claudeAgent: {
    binary: "claude",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
    posixDirectory: ".local/bin",
  },
  codex: {
    binary: "codex",
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
    posixDirectory: ".local/bin",
  },
  antigravity: {
    binary: "agy",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
    posixDirectory: ".local/bin",
  },
  opencode: {
    binary: "opencode",
    posix: "curl -fsSL https://opencode.ai/v2/install | bash",
    windows: null,
    posixDirectory: ".opencode/bin",
  },
  githubCopilot: {
    binary: "copilot",
    posix: "curl -fsSL https://gh.io/copilot-install | bash",
    windows: null,
    posixDirectory: ".local/bin",
  },
  kiro: {
    binary: "kiro-cli",
    posix: "curl -fsSL https://cli.kiro.dev/install | bash",
    windows: null,
    posixDirectory: ".local/bin",
  },
  pi: {
    binary: "pi",
    posix: "curl -fsSL https://pi.dev/install.sh | sh",
    windows: null,
    posixDirectory: ".pi/agent/bin",
  },
  muse: {
    binary: "muse",
    posix: "curl -fsSL https://dev.meta.ai/install.sh | bash",
    windows: null,
    posixDirectory: ".local/bin",
  },
  fx: {
    binary: "fx",
    posix: "curl -fsSL https://fx.sh/setup.sh | bash",
    windows: null,
    posixDirectory: ".local/bin",
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALL_COMMANDS;
export const VENDOR_CLI_INSTALL_DRIVERS = Object.keys(
  VENDOR_CLI_INSTALL_COMMANDS,
) as ReadonlyArray<VendorCliInstallDriver>;

export function isVendorCliInstallDriver(driver: string): driver is VendorCliInstallDriver {
  return Object.hasOwn(VENDOR_CLI_INSTALL_COMMANDS, driver);
}

/** The vendor's install command for this platform, or null when it has none there. */
export function vendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string | null {
  const commands = VENDOR_CLI_INSTALL_COMMANDS[driver];
  return platform === "windows" ? commands.windows : commands.posix;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALL_COMMANDS[driver].binary;
}

/**
 * Where each script puts its CLI, given the env the script runs with. None of them changes the
 * PATH of a process that is already running, so the server appends these to the PATH it gives
 * providers.
 */
function vendorCliInstallDirectory(
  driver: VendorCliInstallDriver,
  input: {
    readonly platform: NodeJS.Platform;
    readonly home: string;
    readonly env: NodeJS.ProcessEnv;
  },
): string | null {
  const windows = input.platform === "win32";
  const read = (name: string) =>
    (windows
      ? Object.entries(input.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : input.env[name]
    )?.trim() || undefined;
  if (!windows) {
    return `${read("HOME") ?? input.home}/${VENDOR_CLI_INSTALL_COMMANDS[driver].posixDirectory}`;
  }
  const profile = read("USERPROFILE") ?? input.home;
  const localAppData = read("LOCALAPPDATA") ?? `${profile}\\AppData\\Local`;
  switch (driver) {
    case "claudeAgent":
      return `${profile}\\.local\\bin`;
    case "codex":
      return `${localAppData}\\Programs\\OpenAI\\Codex\\bin`;
    case "antigravity":
      return `${localAppData}\\agy\\bin`;
    default:
      return null;
  }
}

export function vendorCliInstallDirectories(input: {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}): ReadonlyArray<string> {
  return [
    ...new Set(
      VENDOR_CLI_INSTALL_DRIVERS.flatMap((driver) => {
        const directory = vendorCliInstallDirectory(driver, input);
        return directory === null ? [] : [directory];
      }),
    ),
  ];
}
