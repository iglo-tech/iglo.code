// Reports upstream T3 Code runtime names that would collide with an installed T3 Code,
// and Python files: the fork's tooling is TypeScript on Bun.
// Usage: bun .agents/skills/sync-upstream/scripts/check-fork-identity.ts [--root <checkout>]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

type Rule = { label: string; pattern: RegExp; scope?: readonly string[] };

const DOCS = ["docs/user/", "README.md"];

const RULES: Rule[] = [
  { label: "env var T3CODE_*", pattern: /\bT3CODE_[A-Z0-9_]/g },
  // Environment reads only; T3_* TypeScript constants and unexported shell locals cannot collide.
  {
    label: "env var T3_* read",
    pattern: /(?:process\.env\.|env\.|Config\.\w+\(\s*["'])T3_(?!ACP_)[A-Z0-9_]+/g,
  },
  { label: "~/.t3 or worktree .t3 path", pattern: /(?:^|[^A-Za-z0-9_.-])\.t3(?:\/|["'`]|$)/gm },
  { label: "project folder .t3code", pattern: /(?:["'`/])\.t3code(?:\/|["'`]|$)/gm },
  { label: "git ref refs/t3", pattern: /refs\/t3/g },
  { label: "git config key t3-*", pattern: /[."]t3-merge-base/g },
  { label: "npx t3 command", pattern: /\b(?:npx|bunx) t3\b/g },
  { label: "service label", pattern: /com\.t3tools|t3code\.service/g },
  { label: "session cookie", pattern: /\bt3_(?:dev_)?session/g },
  { label: "project file t3.json", pattern: /\bt3\.json\b/g },
  { label: "default port 3773", pattern: /\b3773\b/g },
  { label: "helper/telemetry name", pattern: /t3-resource-monitor|t3code-server|"t3-server"/g },
  {
    label: "MCP server/client name",
    pattern:
      /mcp__?t3[-_]code|\bt3-code\.[a-z]+_|["']t3[-_]code["']\s*:|(?:name|server|serverId): ["']t3[-_]code["']/g,
  },
  {
    label: "t3 CLI command",
    pattern:
      /(?:^|[\s`(])t3 (?:serve|up|update|service|doctor|uninstall|pair|start|status|help|install|triage|connect|auth)\b/gm,
    scope: [...DOCS, "AGENTS.md", "apps/server/src/cli/", "scripts/install"],
  },
  { label: "host t3 CLI lookup", pattern: /\b(?:command -v|which) t3\b/g },
  { label: "t3 executable basename", pattern: /basename\([^)]*\) === ["']t3["']/g },
  {
    label: "t3 launcher file name",
    pattern: /["']t3\.(?:cmd|exe)["']|\? ["']t3\.cmd["'] : ["']t3["']/g,
  },
  {
    label: "t3 runtime file name",
    pattern: /versions\/[^"'`\s]*\/t3["'`]|["']runtime\/versions["'], [\w.]+, ["']t3["']/g,
  },
  { label: "worktree env T3_WORKTREE_*", pattern: /\bT3_WORKTREE_[A-Z_]+/g },
  { label: "npm install path", pattern: /(?:npx|bunx|npm i(?:nstall)?(?: -g)?) @iglo-tech\//g },
  {
    label: "desktop or mobile app",
    pattern: /desktop app|mobile app|iOS app|Android app/gi,
    scope: DOCS,
  },
  { label: "T3 Connect", pattern: /T3 Connect|app\.t3\.codes/g, scope: DOCS },
  { label: "product name", pattern: /\bT3 Code\b/g },
  // Fork MCP tools take bare names: upstream's `t3_x` is `x` here (see fork-differences.md).
  { label: "prefixed MCP tool name", pattern: /Tool\.make\(\s*["'`](?:t3|iglo[-_]code)_/g },
  {
    label: "prefixed MCP tool name in a string",
    pattern:
      /["'`]t3_(?:thread|project|task|delegate|submit|schedule|worktree|pull_request|preview|theme|html|memory|pending|orchestrator|link|watch|create)_[a-z_]+["'`]/g,
  },
];

// Tests and recording tools use arbitrary ports and their own T3_* knobs; nothing ships them.
const TEST_ONLY_RULES = new Set(["env var T3_* read", "default port 3773"]);
const TEST_PATH =
  /(?:\.test\.|\/test\/|\/testing\/|\/testkit\/|\/testFixtures\/|\/testUtils\/|\/fixtures\/|^apps\/server\/scripts\/|^scripts\/lib\/environment-smoke)/;

const SKIP_PREFIXES = [".repos/", ".agents/skills/sync-upstream/", "pnpm-lock.yaml"];

// Reviewed exceptions: [path prefix, rule label, why]. Keep each one justified.
const ALLOW: [string, string, string][] = [
  [
    "TRADEMARK.md",
    "service label",
    "upstream's trademark policy, kept verbatim; it names T3 Code's own apps",
  ],
  ["TRADEMARK.md", "product name", "upstream's trademark policy, kept verbatim"],
  ["CONTRIBUTING.md", "product name", "upstream contribution guide and trademark notice"],
  ["AGENTS.md", "product name", "documents fork scope and upstream T3 Code attribution"],
  [
    "apps/server/src/speech/SpeechService.test.ts",
    "product name",
    "vocabulary fixture: a spoken brand with a digit (T 3 code) exercises term matching",
  ],
  [".github/SECURITY.md", "product name", "upstream security reporting notice"],
  [
    "packages/shared/src/paletteSearch.test.ts",
    "product name",
    "search fixture: a two-word title matching the glued query beside the t3code branch prefix",
  ],
  [
    "packages/shared/src/speech.test.ts",
    "product name",
    "vocabulary fixture: whitespace and case folding of a two-word hint",
  ],
  [
    "docs/internals/06_t3-connect.md",
    "product name",
    "names upstream T3 Code where T3 Connect lives",
  ],
  [
    "apps/server/src/cloud/publicConfig.ts",
    "product name",
    "comment explaining why upstream T3 Code Connect env vars stay ignored",
  ],
  ["patches/", "product name", "upstream patch comments; editing changes the lockfile patch hash"],
  [
    "packages/client-runtime/src/state/filesystem.test.ts",
    "~/.t3 or worktree .t3 path",
    "folder-name fixture for add-project search; never read as a T3 home",
  ],
  [
    "apps/server/src/cloud/publicConfig.test.ts",
    "env var T3CODE_*",
    "proves upstream's T3 Connect env vars have no effect on iglo.code",
  ],
  ["README.md", "product name", "attribution: names the upstream project this fork tracks"],
  ["docs/user/faq.md", "product name", "attribution: the FAQ says which project iglo.code forks"],
  [
    "docs/internals/t3-connect.md",
    "env var T3CODE_*",
    "dormant upstream T3 Connect design; names the relay-side secret in upstream's deployment",
  ],
  [
    ".gitignore",
    "~/.t3 or worktree .t3 path",
    "keeps worktree dev state from before the rename out of commits; nothing writes it now",
  ],
  [
    "packages/shared/src/markdownPipeline.test.ts",
    "~/.t3 or worktree .t3 path",
    "a Windows path fixture for backslash rendering; no runtime reads it",
  ],
  [
    "packages/tailscale/src/tailscale.ts",
    "default port 3773",
    "a comment on Go's decimal port parsing (03773); the code compares the configured port",
  ],
  [
    "apps/server/src/cli/importT3.ts",
    "~/.t3 or worktree .t3 path",
    "default source home of the sanctioned one-time import; opened only through a private staged copy, never written",
  ],
  [
    "apps/server/src/cli/importT3.ts",
    "product name",
    "user-facing prompts and errors of the sanctioned T3 Code import command",
  ],
  [
    "apps/server/src/cli/importT3.test.ts",
    "product name",
    "tests for the sanctioned T3 Code import command",
  ],
  [
    "apps/server/src/binCli.ts",
    "product name",
    "help text of the sanctioned T3 Code import command",
  ],
  [
    "apps/server/src/cli/serverCommand.ts",
    "product name",
    "comment documenting the sanctioned first-run T3 Code import offer",
  ],
  [
    "apps/server/src/persistence/reconcileUpstreamMigrationLedger.ts",
    "product name",
    "reconciles an upstream T3 Code migration ledger during the sanctioned import",
  ],
  [
    "apps/server/src/persistence/reconcileUpstreamMigrationLedger.test.ts",
    "product name",
    "tests for upstream T3 Code migration ledger reconciliation",
  ],
  [
    "apps/web/src/components/wrapped/slides.tsx",
    "product name",
    "attribution: the bundled Wrapped rankings were measured among T3 Code users",
  ],
  [
    "apps/web/src/i18n/translations/",
    "product name",
    "attribution: Wrapped's comparisons with T3 Code users",
  ],
  [
    "packages/shared/src/wrappedEveryone.ts",
    "product name",
    "attribution: says whose usage the bundled Wrapped cutoffs describe",
  ],
  [
    "packages/shared/src/wrappedReport.ts",
    "product name",
    "attribution: says whose usage a Wrapped place is measured against",
  ],
  [
    "docs/user/usage.md",
    "product name",
    "attribution: says whom the Wrapped rankings compare with",
  ],
  [
    "docs/user/install.md",
    "product name",
    "the migration link names the upstream project users migrate from",
  ],
  [
    "docs/user/README.md",
    "product name",
    "the migration link names the upstream project users migrate from",
  ],
  [
    "docs/user/migrate-from-t3-code.md",
    "product name",
    "user doc for the sanctioned migration; it names the upstream product throughout",
  ],
  [
    "docs/user/migrate-from-t3-code.md",
    "~/.t3 or worktree .t3 path",
    "documents the import's default source home and the old home's worktrees/scratch that stay in place",
  ],
  [
    "apps/server/src/mcp/McpHttpServer.test.ts",
    "prefixed MCP tool name in a string",
    "older prompts still name tools with the retired prefix",
  ],
  [
    "apps/server/src/orchestration-v2/toolItemStorage.test.ts",
    "prefixed MCP tool name in a string",
    "tool items stored before the rename keep the old name",
  ],
  [
    "packages/provider-acp/src/server/runtimeModel.test.ts",
    "prefixed MCP tool name in a string",
    "tool calls from sessions started before the rename keep the old name",
  ],
];

export type Hit = { path: string; line: number; label: string; text: string };

const trackedFiles = (root: string) =>
  Bun.spawnSync(["git", "ls-files", "-z"], { cwd: root })
    .stdout.toString()
    .split("\0")
    .filter(Boolean);

const allowed = (path: string, label: string) =>
  ALLOW.some(([prefix, rule]) => path.startsWith(prefix) && rule === label);

const decoder = new TextDecoder("utf-8", { fatal: true });

export const check = (root: string, files = trackedFiles(root)) => {
  const hits: Hit[] = [];
  for (const path of files) {
    const target = NodePath.join(root, path);
    if (
      path.startsWith(".repos/") ||
      !NodeFS.lstatSync(target, { throwIfNoEntry: false })?.isFile()
    ) {
      continue;
    }
    if (path.endsWith(".py")) {
      hits.push({
        path,
        line: 1,
        label: "Python file",
        text: "port it to TypeScript run with Bun",
      });
      continue;
    }
    if (SKIP_PREFIXES.some((prefix) => path.startsWith(prefix))) continue;
    let text: string;
    try {
      text = decoder.decode(NodeFS.readFileSync(target));
    } catch {
      continue;
    }
    const lines = text.split("\n");
    for (const { label, pattern, scope } of RULES) {
      if (scope && !scope.some((prefix) => path.startsWith(prefix))) continue;
      if (allowed(path, label) || (TEST_ONLY_RULES.has(label) && TEST_PATH.test(path))) continue;
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(0, match.index).split("\n").length;
        hits.push({ path, line, label, text: lines[line - 1]!.trim().slice(0, 140) });
      }
    }
  }
  return hits;
};

if (import.meta.main) {
  const { values } = NodeUtil.parseArgs({ options: { root: { type: "string" } } });
  const hits = check(NodePath.resolve(values.root ?? process.cwd()));
  for (const { path, line, label, text } of hits)
    console.log(`${path}:${line}: [${label}] ${text}`);
  if (hits.length > 0) {
    console.error(
      `\n${hits.length} upstream identity hit(s). Rename them per the naming table in sync-upstream's fork-differences.md, or add a justified ALLOW entry.`,
    );
    process.exit(1);
  }
  console.log("No upstream runtime identity found.");
}
