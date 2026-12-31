# Scripts

Write repository and package scripts in TypeScript with `effect/cli` for arguments and Effect platform
services for files, processes and config, run directly by the Bun version in `.bun-version`
(`#!/usr/bin/env bun`). The fork keeps no Python. Scope resources and export testable
[Effect functions](02_effect-services.md). Guard the main entry with `if (import.meta.main)`.
Follow [resolve-nightly-release.ts](../../scripts/resolve-nightly-release.ts) and
[build-cli-archive.ts](../../scripts/build-cli-archive.ts).

Exceptions are bootstrap shims that run before dependencies exist (such as `scripts/install.sh`) and
workflow helpers in `.github/scripts/*.cjs`.
