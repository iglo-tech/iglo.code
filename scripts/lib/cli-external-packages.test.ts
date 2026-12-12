import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import serverPackageJson from "../../apps/server/package.json" with { type: "json" };

import { findEsmImportsOfExternalPackages } from "./cli-executable-imports.ts";

import {
  cliAotExternalArgs,
  isRuntimeExternalCliDependency,
  findInlinedExternalPackages,
  selectCliRuntimeExternalDependencies,
  shouldBundleCliDependency,
} from "./cli-external-packages.ts";

// Native bindings live in optionalDependencies; checking dependencies alone misses them.
const PackageManifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependenciesMeta: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ optional: Schema.optional(Schema.Boolean) })),
  ),
});
type PackageManifest = typeof PackageManifest.Type;

const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest));

describe("shouldBundleCliDependency", () => {
  it("leaves native addons and their dlopen wrappers external", () => {
    for (const id of [
      "ffi-rs",
      "@yuuang/ffi-rs-win32-x64-msvc",
      "@ff-labs/fff-node",
      "@napi-rs/keyring",
      "transcribe-cpp",
      "@transcribe-cpp/win32-x64-cpu-vulkan",
      "koffi",
      "onnxruntime-node",
      "@clerk/electron-passkeys",
      "node-addon-api",
    ]) {
      assert.strictEqual(shouldBundleCliDependency(id), false, id);
    }
  });
});

describe("cliAotExternalArgs", () => {
  it("externalizes ws and disk-backed packages while keeping ws-rpc bundled", () => {
    const args = cliAotExternalArgs();
    const patterns = args.filter((_, index) => index % 2 === 1);
    assert.strictEqual(args.length % 2, 0);
    assert.ok(args.every((value, index) => (index % 2 === 0 ? value === "--external" : true)));
    for (const expected of [
      "ws",
      "@ff-labs/*",
      "@cursor/sdk",
      "@cursor/sdk/*",
      "playwright-core",
      "undici",
      "zod",
    ]) {
      assert.ok(patterns.includes(expected), `missing --external ${expected}`);
    }
    assert.strictEqual(patterns.includes("ws-rpc"), false);
  });
});

describe("selectCliRuntimeExternalDependencies", () => {
  it("keeps only runtime-external dependency roots for the archive", () => {
    assert.deepStrictEqual(
      selectCliRuntimeExternalDependencies({
        "@ff-labs/fff-node": "2.0.0",
        effect: "3.0.0",
        "node-pty": "4.0.0",
      }),
      {
        "@ff-labs/fff-node": "2.0.0",
      },
    );
  });

  it("selects every external root declared by the server", () => {
    assert.deepStrictEqual(
      Object.keys(selectCliRuntimeExternalDependencies(serverPackageJson.dependencies)).sort(),
      [
        "@breezystack/lamejs",
        "@cursor/sdk",
        "@ff-labs/fff-node",
        "ffi-rs",
        "koffi",
        "onnxruntime-node",
        "playwright-core",
        "speech-rule-engine",
        "transcribe-cpp",
        "undici",
        "zod",
      ],
    );
  });
});

it.layer(NodeServices.layer)("external package dependency closure", (it) => {
  // Read the pnpm store directly: isolation hides transitive names and exports maps can block package.json.
  const readInstalledPackages = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const storeDir = path.resolve(
      path.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../node_modules/.pnpm",
    );

    // Paths under store files such as lock.yaml raise ENOTDIR, not absence.
    const isPresent = (candidate: string) =>
      fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false));

    const installed = new Map<string, PackageManifest>();
    if (!(yield* isPresent(storeDir))) return installed;

    for (const entry of yield* fileSystem.readDirectory(storeDir)) {
      const modulesDir = path.join(storeDir, entry, "node_modules");
      if (!(yield* isPresent(modulesDir))) continue;

      for (const owner of yield* fileSystem.readDirectory(modulesDir)) {
        const names = owner.startsWith("@")
          ? (yield* fileSystem.readDirectory(path.join(modulesDir, owner))).map(
              (scoped) => `${owner}/${scoped}`,
            )
          : [owner];

        for (const name of names) {
          if (installed.has(name)) continue;
          const manifestPath = path.join(modulesDir, name, "package.json");
          if (!(yield* isPresent(manifestPath))) continue;
          installed.set(name, decodeManifest(yield* fileSystem.readFileString(manifestPath)));
        }
      }
    }
    return installed;
  }).pipe(Effect.cached, Effect.runSync);

  const isRuntimeExternal = isRuntimeExternalCliDependency;
  // Only onnxruntime-node's postinstall requires these; its runtime needs onnxruntime-common.
  const installScriptOnly = new Set([
    "onnxruntime-node -> adm-zip",
    "onnxruntime-node -> global-agent",
  ]);

  it.effect("finds the runtime-external packages on disk", () =>
    Effect.gen(function* () {
      const installed = yield* readInstalledPackages;
      const found = [...installed.keys()].filter(isRuntimeExternal);

      // Without this the closure check below can pass vacuously: if nothing is
      // read, nothing is checked. Require the disk-backed roots shipped
      // on every supported target.
      for (const required of ["@cursor/sdk", "@ff-labs/fff-node", "playwright-core"]) {
        assert.ok(
          found.includes(required),
          `expected ${required} in the pnpm store; the closure check is only meaningful if it can read these (found ${found.length})`,
        );
      }
    }),
  );

  it.effect("keeps every runtime dependency of an external package external too", () =>
    Effect.gen(function* () {
      const installed = yield* readInstalledPackages;
      const violations: string[] = [];
      const seen = new Set<string>();
      const queue = [...installed.keys()].filter(isRuntimeExternal);

      for (const name of queue) {
        if (seen.has(name)) continue;
        seen.add(name);

        const manifest = installed.get(name);
        if (!manifest) continue;

        const declared = {
          ...manifest.dependencies,
          ...manifest.optionalDependencies,
          ...manifest.peerDependencies,
        };
        for (const dependency of Object.keys(declared)) {
          if (installScriptOnly.has(`${name} -> ${dependency}`)) continue;
          if (!isRuntimeExternal(dependency)) {
            violations.push(`${name} -> ${dependency}`);
          }
          if (!seen.has(dependency)) queue.push(dependency);
        }
      }

      assert.deepStrictEqual(
        violations,
        [],
        `these dependencies of external packages would be bundled away and fail to resolve under WSL: ${violations.join(", ")}`,
      );
    }),
  );

  // The stage installs only externals the server lists, so a required peer must be reachable from them.
  it.effect("stages a provider for every required peer of a staged external", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const installed = yield* readInstalledPackages;
      const server = decodeManifest(
        yield* fileSystem.readFileString(
          path.resolve(
            path.dirname(NodeURL.fileURLToPath(import.meta.url)),
            "../../apps/server/package.json",
          ),
        ),
      );

      const staged = new Set<string>();
      const queue = Object.keys(selectCliRuntimeExternalDependencies(server.dependencies ?? {}));
      for (const name of queue) {
        if (staged.has(name)) continue;
        staged.add(name);
        const manifest = installed.get(name);
        queue.push(
          ...Object.keys({ ...manifest?.dependencies, ...manifest?.optionalDependencies }),
        );
      }

      const missing = [...staged].flatMap((name) => {
        const manifest = installed.get(name);
        return Object.keys(manifest?.peerDependencies ?? {})
          .filter((peer) => !manifest?.peerDependenciesMeta?.[peer]?.optional && !staged.has(peer))
          .map((peer) => `${name} -> ${peer}`);
      });

      assert.deepStrictEqual(
        missing,
        [],
        `these peers of staged external packages are missing from the packaged app; add them to apps/server dependencies: ${missing.join(", ")}`,
      );
    }),
  );
});

describe("findInlinedExternalPackages", () => {
  it("flags an external package that was inlined", () => {
    const result = findInlinedExternalPackages([
      "\0rolldown/runtime.js",
      "../../node_modules/.pnpm/node-addon-api@7.1.1/node_modules/node-addon-api/index.js",
      "../../node_modules/.pnpm/node-gyp-build-optional-packages@5.2.2/node_modules/node-gyp-build-optional-packages/index.js",
      "../src/server/main.ts",
    ]);

    assert.deepStrictEqual(result.inlined, ["node-addon-api", "node-gyp-build-optional-packages"]);
    assert.strictEqual(result.moduleCount, 4);
  });

  it("does not report the pnpm store directory as a package", () => {
    const result = findInlinedExternalPackages([
      "../../node_modules/.pnpm/effect@4.0.0/node_modules/effect/dist/index.js",
    ]);
    assert.deepStrictEqual(result.inlinedPackages, ["effect"]);
  });
});

describe("findEsmImportsOfExternalPackages", () => {
  it("flags static and dynamic imports of file-backed packages", () => {
    const source = [
      'import { FileFinder } from "@ff-labs/fff-node";',
      'import * as fs from "fs";',
      'import { createRequire } from "node:module";',
      'const keyring = () => import("@napi-rs/keyring");',
      'const data = () => import("@ff-labs/fff-bin-linux-x64-gnu", { with: { type: "json" } });',
      'const lazy = () => import(/* @vite-ignore */ "ffi-rs");',
      'const local = () => import("./chunk-abc.mjs");',
    ].join("\n");

    assert.deepStrictEqual(findEsmImportsOfExternalPackages(source), [
      "@ff-labs/fff-bin-linux-x64-gnu",
      "@ff-labs/fff-node",
      "@napi-rs/keyring",
      "ffi-rs",
    ]);
  });

  it("allows Bun built-ins in static and dynamic imports", () => {
    assert.deepStrictEqual(
      findEsmImportsOfExternalPackages('const load = () => import("bun:sqlite");'),
      [],
    );
    assert.deepStrictEqual(
      findEsmImportsOfExternalPackages('import { Database } from "bun:sqlite";'),
      [],
    );
  });
});
