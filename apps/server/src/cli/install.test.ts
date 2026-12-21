import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import { installCli } from "./install.ts";

const VERSION = packageJson.version;

/** A standalone runtime in a temp T3 home. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-install-" });
  const runtimeDir = path.join(root, ".iglo.code/runtime");
  const executable = path.join(runtimeDir, "versions", VERSION, "iglo.code");
  yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
  yield* fs.writeFileString(executable, "");
  const binDir = path.join(root, "bin");
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: NodeJS.ProcessEnv = {}) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, executable),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/usr/bin",
        SHELL: "/bin/zsh",
        IGLO_CODE_INSTALL_BIN_DIR: binDir,
        ...env,
      }),
    );
  return {
    root,
    runtimeDir,
    executable,
    link: path.join(binDir, "iglo.code"),
    provide,
  };
});

it.layer(NodeServices.layer)("iglo.code install", (it) => {
  it.effect("installs the running runtime, records it, and never replaces another t3", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, runtimeDir, executable, link, provide } = yield* setup;

      const older = path.join(runtimeDir, "versions/0.0.1/iglo.code");
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* fs.symlink(older, link);
      const installed = yield* provide(installCli());
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
      assert.isFalse(installed.onPath);
      assert.include(installed.pathCommand, "$HOME/bin");

      // A link written through a symlinked T3 home is still ours.
      const alias = path.join(root, "alias");
      yield* fs.symlink(path.join(root, ".iglo.code"), alias);
      yield* fs.remove(link);
      yield* fs.symlink(path.join(alias, "runtime/versions", VERSION, "iglo.code"), link);
      const onPath = yield* provide(installCli(), { PATH: `/usr/bin:${path.join(root, "bin")}/` });
      assert.isTrue(onPath.onPath);
      // Another iglo.code earlier on PATH still runs first, so `iglo.code` would not run this one.
      const binDir = path.join(root, "bin");
      const otherBin = path.join(root, "other-bin");
      yield* fs.makeDirectory(otherBin);
      yield* fs.writeFileString(path.join(otherBin, "iglo.code"), "", { mode: 0o755 });
      const installIn = (cwd: string, PATH: string) =>
        provide(installCli().pipe(Effect.provideService(HostProcess.WorkingDirectory, cwd)), {
          PATH,
        });
      const assertShadowed = (result: Effect.Success<ReturnType<typeof installCli>>) => {
        assert.isFalse(result.onPath);
        assert.equal(result.shadowedBy, path.join(otherBin, "iglo.code"));
        assert.isUndefined(result.pathCommand);
      };
      assertShadowed(yield* provide(installCli(), { PATH: `${otherBin}:${binDir}` }));
      // Relative and empty entries resolve against the working directory.
      assertShadowed(yield* installIn(root, `other-bin:${binDir}`));
      assertShadowed(yield* installIn(otherBin, `:${binDir}`));
      // An empty PATH is not the working directory.
      const offPath = yield* installIn(otherBin, "");
      assert.isUndefined(offPath.shadowedBy);
      assert.isDefined(offPath.pathCommand);
      // A symlink to binDir, or a relative entry to it that wins first, is this install.
      yield* fs.remove(alias);
      yield* fs.symlink(binDir, alias);
      for (const pathEnv of [`${alias}:${otherBin}`, `bin:other-bin:${binDir}`]) {
        const installedOnPath = yield* installIn(root, pathEnv);
        assert.isTrue(installedOnPath.onPath);
        assert.isUndefined(installedOnPath.shadowedBy);
      }
      yield* fs.remove(alias);
      yield* fs.remove(path.join(otherBin, "iglo.code"));
      yield* fs.makeDirectory(path.join(otherBin, "iglo.code"));
      const directory = yield* provide(installCli(), {
        PATH: `${otherBin}:${path.join(root, "bin")}`,
      });
      assert.isTrue(directory.onPath);
      assert.isUndefined(directory.shadowedBy);
      const recorded = yield* fs.readFileString(path.join(runtimeDir, "launchers"));
      assert.equal(recorded, `\n${yield* fs.realPath(path.join(root, "bin"))}/iglo.code\n`);

      yield* fs.remove(link);
      yield* fs.writeFileString(link, "#!/bin/sh\n");
      const error = yield* provide(installCli()).pipe(Effect.flip);
      assert.include(error.message, "Another iglo.code is already at");
      assert.equal(yield* fs.readFileString(link), "#!/bin/sh\n");

      // Only `<version>/iglo.code` is ours, not another program inside a version.
      yield* fs.remove(link);
      yield* fs.symlink(path.join(runtimeDir, "versions/0.0.1/node"), link);
      const sibling = yield* provide(installCli()).pipe(Effect.flip);
      assert.include(sibling.message, "Another iglo.code is already at");
      // This home's desktop launcher is replaced, as install.sh does.
      yield* fs.remove(link);
      yield* fs.symlink(path.join(root, ".iglo.code/bin/iglo.code"), link);
      yield* provide(installCli());
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

      // A script an earlier install wrote is ours too.
      yield* fs.writeFileString(link, posixLauncherScript(older));
      yield* provide(installCli());
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

      // install.sh can have written the script through a symlinked IGLO_CODE_HOME.
      yield* fs.makeDirectory(path.dirname(older));
      yield* fs.writeFileString(older, "", { mode: 0o755 });
      yield* fs.symlink(path.join(root, ".iglo.code"), alias);
      yield* fs.writeFileString(
        link,
        posixLauncherScript(path.join(alias, "runtime/versions/0.0.1/iglo.code")),
      );
      yield* provide(installCli());
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));

      // An empty spot is created exclusively: a file that appears first is kept.
      yield* fs.remove(link);
      const racing = installCli().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            fs
              .writeFileString(to, "#!/bin/sh\necho raced\n")
              .pipe(Effect.andThen(fs.link(from, to))),
        }),
      );
      assert.include((yield* provide(racing).pipe(Effect.flip)).message, "Could not write");
      assert.equal(yield* fs.readFileString(link), "#!/bin/sh\necho raced\n");
      yield* fs.remove(link);

      // Windows writes an iglo.code.cmd: only over its own, and only for paths cmd can run.
      const shim = path.join(root, "bin", "iglo.code.cmd");
      const windows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        provide(effect.pipe(Effect.provideService(HostProcess.Platform, "win32")));
      const desktopShim =
        '@echo off\r\nrem Written by iglo.code\r\n"C:\\iglo.code\\iglo.code.exe" "x" %*\r\n';
      yield* fs.writeFileString(shim, desktopShim);
      const foreignShim = yield* windows(installCli()).pipe(Effect.flip);
      assert.include(foreignShim.message, "Another iglo.code is already at");
      assert.equal(yield* fs.readFileString(shim), desktopShim);
      // A user's wrapper that also runs a managed iglo.code.exe is still theirs.
      const wrapper = `@echo off\r\nset FOO=1\r\n"${path.join(runtimeDir, "versions/0.0.1/iglo.code.exe")}" %*`;
      yield* fs.writeFileString(shim, wrapper);
      yield* windows(installCli()).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(shim), wrapper);
      // A dangling symlink is not free; writing through it would land outside the bin folder.
      const elsewhere = path.join(root, "elsewhere.cmd");
      yield* fs.remove(shim);
      yield* fs.symlink(elsewhere, shim);
      yield* windows(installCli()).pipe(Effect.flip);
      assert.isFalse(yield* fs.exists(elsewhere));
      yield* fs.remove(shim);
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(runtimeDir, "versions/0.0.1/iglo.code.exe")}" %*`,
      );
      const windowsInstalled = yield* windows(installCli());
      assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${executable}" %*`);
      // A PowerShell command for this window; the saved PATH is left to the user.
      assert.equal(windowsInstalled.pathCommand, `$env:Path += ';${path.join(root, "bin")}'`);
      // A shim written through a junctioned iglo.code home is still ours.
      const olderExe = path.join(runtimeDir, "versions/0.0.1/iglo.code.exe");
      yield* fs.writeFileString(olderExe, "");
      const junction = path.join(root, "junction");
      yield* fs.symlink(path.join(root, ".iglo.code"), junction);
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(junction, "runtime/versions/0.0.1/iglo.code.exe")}" %*`,
      );
      yield* windows(installCli());
      assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${executable}" %*`);
      const unrunnable = yield* windows(
        installCli().pipe(
          Effect.provideService(
            HostProcess.ExecutablePath,
            path.join(runtimeDir, "versions/100%/iglo.code"),
          ),
        ),
      ).pipe(Effect.flip);
      assert.include(unrunnable.message, "has % or non-ASCII characters");
    }),
  );

  it.effect(
    "recognizes pruned and desktop launchers through a symlinked home, not traversals",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, runtimeDir, executable, link, provide } = yield* setup;
        const alias = path.join(root, "alias");
        const binDir = path.dirname(link);
        const pruned = path.join(alias, "runtime/versions/0.0.1/iglo.code");
        const desktop = path.join(alias, "bin/iglo.code");
        const outside = path.join(root, "outside");
        yield* fs.symlink(path.join(root, ".iglo.code"), alias);
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.makeDirectory(path.join(outside, "d0/d1/d2"), { recursive: true });
        yield* fs.makeDirectory(path.join(outside, "bin"));
        yield* fs.writeFileString(path.join(outside, "iglo.code"), "", { mode: 0o755 });
        yield* fs.writeFileString(path.join(outside, "bin/iglo.code"), "", { mode: 0o755 });
        yield* fs.symlink(path.join(outside, "d0/d1/d2"), path.join(runtimeDir, "versions/evil"));
        yield* fs.makeDirectory(path.join(runtimeDir, "versions/0.0.1\\tools"));
        yield* fs.writeFileString(path.join(runtimeDir, "versions/0.0.1\\tools/iglo.code"), "", {
          mode: 0o755,
        });

        const replaced = <E>(write: Effect.Effect<void, E>) =>
          Effect.gen(function* () {
            yield* fs.remove(link, { force: true });
            yield* write;
            yield* provide(installCli());
            assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
          });
        yield* replaced(fs.writeFileString(link, posixLauncherScript(pruned)));
        yield* replaced(fs.symlink(path.relative(binDir, pruned), link));
        yield* replaced(fs.symlink(desktop, link));
        // install.sh writes `/cwd/./home/...` for a relative IGLO_CODE_HOME.
        yield* replaced(
          fs.writeFileString(
            link,
            posixLauncherScript(`${root}/./.iglo.code/runtime/versions/${VERSION}/iglo.code`),
          ),
        );
        yield* replaced(
          fs.writeFileString(
            link,
            posixLauncherScript(`${root}/bin/../.iglo.code/runtime/versions/${VERSION}/iglo.code`),
          ),
        );
        yield* replaced(fs.symlink(`../alias/runtime/./versions/${VERSION}/iglo.code`, link));

        const rejected = [
          // `..` after a symlinked directory leaves it in the kernel's walk, not the lexical one.
          `${alias}/runtime/versions/evil/../0.0.1/iglo.code`,
          `${alias}/runtime/versions/evil/../${VERSION}/iglo.code`,
          `${alias}/runtime/versions/evil/../../../bin/iglo.code`,
          `${alias}/runtime/versions/missing/../0.0.1/iglo.code`,
          // On POSIX this is one literal filename in binDir, not a path up to the runtime.
          "..\\.iglo.code\\runtime\\versions\\0.0.1\\iglo.code",
          "../alias/runtime/versions/0.0.1\\iglo.code",
          // A backslash inside the version directory, followed by a real separator.
          "../alias/runtime/versions/0.0.1\\tools/iglo.code",
          path.join(outside, "iglo.code"),
        ];
        for (const bad of rejected) {
          yield* fs.remove(link, { force: true });
          yield* fs.symlink(bad, link);
          const error = yield* provide(installCli()).pipe(Effect.flip);
          assert.include(error.message, "Another iglo.code is already at", bad);
        }

        // A desktop launcher that is itself a link to a foreign binary is not ours.
        yield* fs.makeDirectory(path.join(root, ".iglo.code/bin"));
        yield* fs.symlink(
          path.join(outside, "iglo.code"),
          path.join(root, ".iglo.code/bin/iglo.code"),
        );
        yield* fs.remove(link);
        yield* fs.symlink(desktop, link);
        const hijacked = yield* provide(installCli()).pipe(Effect.flip);
        assert.include(hijacked.message, "Another iglo.code is already at");
      }),
  );
});
