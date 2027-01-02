import "vite-plus/test/config";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown embeds the server assets and Pi extension as source text.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- tsdown needs the asset path when it reads this config.
import * as NodePath from "node:path";
import { defineConfig, mergeConfig } from "vite-plus";

import baseConfig from "../../vite.config.ts";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version.ts";
import packageJson from "./package.json" with { type: "json" };
import { WeightedShardSequencer } from "./src/testUtils/weightedShardSequencer.ts";

// NSIS install time tracks file count, not bytes.
import {
  isExternalCliDependency,
  shouldBundleCliDependency,
} from "../../scripts/lib/cli-external-packages.ts";

export { shouldBundleCliDependency };

const sourceDir = NodePath.join(import.meta.dirname, "src");
// Vitest also loads this config. Walking src here makes every cached test task
// depend on unrelated files. Read the embedded assets only when packing the CLI.
const readServerAssets = () =>
  Object.fromEntries(
    NodeFS.globSync("**/*.raw.{html,js,mjs,cjs}", { cwd: sourceDir })
      .sort()
      .map((file) => [
        file.replaceAll("\\", "/"),
        NodeFS.readFileSync(NodePath.join(sourceDir, file), "utf8"),
      ]),
  );

const serverManifestPath = NodePath.join(import.meta.dirname, "package.json");
// An explicit APP_VERSION wins; it can equal the manifest at a commit tagged otherwise.
const buildVersion =
  process.env.APP_VERSION?.trim() ||
  resolveTaggedSourceVersion(NodePath.join(import.meta.dirname, "../.."), packageJson.version);
const cliBuildChannel = /^[^-+]+-(?:nightly|preview)\./.test(buildVersion) ? "nightly" : "latest";
// Official release workflows set the telemetry channel; local builds and forks use "dev".
const TELEMETRY_CHANNELS = ["stable", "nightly", "preview", "dev"];
const telemetryChannel = process.env.IGLO_CODE_TELEMETRY_CHANNEL?.trim() || "dev";
if (!TELEMETRY_CHANNELS.includes(telemetryChannel)) {
  throw new Error(
    `IGLO_CODE_TELEMETRY_CHANNEL must be one of ${TELEMETRY_CHANNELS.join(", ")}, got "${telemetryChannel}".`,
  );
}

// Emit one module graph before Bun compiles it; bundling Effect keeps one shared HTTP/auth context.
const packExecutable = process.env.IGLO_CODE_PACK_EXE === "1";
const bundledOfficeEngines = new Set<string>();
// Inside the compiled CLI import.meta.url is Bun's virtual root; the client sits beside the executable.
const bundleUrl = packExecutable
  ? 'process.getBuiltinModule("node:url").pathToFileURL(process.execPath)'
  : "import.meta.url";

// The root config's `projects` route repo-root runs to package configs,
// including this one. Inheriting them would make this config a container.
const { projects: _rootTestProjects, ...baseTestConfig } = baseConfig.test ?? {};
// Workspace cache configuration is invalid on a package config.
const { run: _rootRunConfig, ...basePackageConfig } = baseConfig;

export default mergeConfig(
  { ...basePackageConfig, test: baseTestConfig },
  defineConfig({
    run: {
      tasks: {
        build: {
          command: "bun scripts/cli.ts build",
          dependsOn: ["@t3tools/web#build"],
          cache: false,
        },
      },
    },
    pack: {
      plugins: [
        {
          // Every server module reads its version from this manifest import.
          name: "t3code:build-version",
          load(id) {
            if (NodePath.resolve(id) !== serverManifestPath) return;
            return {
              code: JSON.stringify({ ...packageJson, version: buildVersion }),
              moduleType: "json",
            };
          },
        },
        {
          // T3 always launches the user's Copilot CLI. The SDK's in-process runtime is unused, and
          // it imports koffi, which a single executable cannot load.
          name: "t3code:copilot-in-process-runtime",
          load: {
            filter: { id: /copilot-sdk[\\/]dist[\\/]ffiRuntimeHost\.js$/ },
            handler: () => ({ code: "export const FfiRuntimeHost = undefined;", moduleType: "js" }),
          },
        },
        {
          // The web client beside the bundle already ships these engines.
          name: "t3code:office-engines",
          transform: {
            filter: { id: /@betteroffice/, code: /_bg\.wasm/ },
            handler: (source) => ({
              map: null,
              code: source.replaceAll(
                /new URL\("\.\/generated\/(?:edit\/)?((?:docx_edit|pptx_wasm|xlsx_wasm)_bg)\.wasm",import\.meta\.url\)/g,
                (_, engine: string) => {
                  bundledOfficeEngines.add(engine);
                  const assets = `new URL("./client/assets/",${bundleUrl})`;
                  return `new URL(process.getBuiltinModule("node:fs").readdirSync(${assets}).find((name)=>name.startsWith("${engine}-")),${assets})`;
                },
              ),
            }),
          },
          buildEnd() {
            if (bundledOfficeEngines.size !== 3)
              this.error("BetterOffice changed how it locates its engines.");
          },
        },
      ],
      // SEA embeds one entry; expose the history worker as a hidden subcommand.
      entry: packExecutable ? ["src/bin.ts"] : ["src/bin.ts", "src/claude-history-worker.ts"],
      outDir: packExecutable ? "dist-exe" : "dist",
      sourcemap: !packExecutable,
      // The runtime keeps every loaded module's source resident.
      minify: true,
      clean: true,
      outputOptions: {
        // One non-ASCII character makes the engine store a chunk's whole source as UTF-16.
        charset: "ascii",
        keepNames: true,
      },
      // jsonc-parser's UMD main requires its own files at runtime, which the bundle cannot follow.
      alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
      deps: {
        // alwaysBundle=false has no opinion; neverBundle must retain transitive native acceleration.
        alwaysBundle: shouldBundleCliDependency,
        neverBundle: (id: string) => isExternalCliDependency(id),
        onlyBundle: false,
      },
      banner: {
        js: "#!/usr/bin/env bun\n",
      },
      define: {
        get __T3CODE_SERVER_ASSETS__() {
          return JSON.stringify(readServerAssets());
        },
        get __T3CODE_PI_MCP_EXTENSION__() {
          return JSON.stringify(
            NodeFS.readFileSync(
              new URL("../../packages/provider-pi/src/server/mcpExtension.ts", import.meta.url),
              "utf8",
            ),
          );
        },
        __T3CODE_BUILD_CHANNEL__: JSON.stringify(cliBuildChannel),
        __T3CODE_TELEMETRY_CHANNEL__: JSON.stringify(telemetryChannel),
      },
    },
    test: {
      // Real git, sqlite and server fixtures; leave headroom so load does not stretch their waits.
      maxWorkers: "75%",
      // Vitest requires its own group for a project with a different maxWorkers.
      sequence: { sequencer: WeightedShardSequencer, groupOrder: 1 },
      setupFiles: [
        "./src/testUtils/gitConfig.setup.ts",
        "./src/testUtils/managedServiceEnv.setup.ts",
        "./src/testUtils/telemetry.setup.ts",
        "./src/testUtils/providerCommits.setup.ts",
      ],
      hookTimeout: 120_000,
      testTimeout: 120_000,
    },
  }),
);
