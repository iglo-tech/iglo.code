// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell installer through a PTY and a gated HTTP fixture.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer terminal", () => {
  it.each([false, true])(
    "preserves download and install behavior (HTTP failure: %s)",
    async (fail) => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-progress-"));
      const version = "1.2.3";
      const stem = `iglo.code-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
      const archiveName = `${stem}.tar.gz`;
      let resumeDownload: (() => void) | undefined;
      let sawPartialProgress = false;
      let output = "";
      await NodeFSP.mkdir(NodePath.join(root, stem));
      await NodeFSP.writeFile(
        NodePath.join(root, stem, "iglo.code"),
        "#!/bin/sh\necho 't3 v1.2.3'\n",
        {
          mode: 0o755,
        },
      );
      await NodeFSP.writeFile(
        NodePath.join(root, stem, "payload"),
        NodeCrypto.randomBytes(64 * 1024),
      );
      NodeChildProcess.execFileSync("tar", [
        "-czf",
        NodePath.join(root, archiveName),
        "-C",
        root,
        stem,
      ]);
      const archive = await NodeFSP.readFile(NodePath.join(root, archiveName));
      const checksum = NodeCrypto.createHash("sha256").update(archive).digest("hex");
      const server = NodeHttp.createServer((request, response) => {
        if (request.url?.endsWith("/SHA256SUMS")) {
          response.end(`${checksum}  ${archiveName}\n`);
        } else if (fail) {
          response.writeHead(500).end();
        } else {
          response.writeHead(200, { "Content-Length": archive.length });
          resumeDownload = () => response.end(archive.subarray(Math.floor(archive.length / 2)));
          response.write(archive.subarray(0, Math.floor(archive.length / 2)));
        }
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const installer = NodePath.resolve(import.meta.dirname, "install.sh").replaceAll(
        "'",
        "'\\''",
      );
      const child = NodeChildProcess.spawn("script", ["-qec", `sh '${installer}'`, "/dev/null"], {
        env: {
          ...process.env,
          TERM: "xterm",
          NO_COLOR: "1",
          IGLO_CODE_VERSION: version,
          IGLO_CODE_HOME: NodePath.join(root, "home"),
          IGLO_CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
          IGLO_CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        if (!sawPartialProgress && /\b[1-9]\d?%/.test(output)) {
          sawPartialProgress = true;
          resumeDownload?.();
        }
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      try {
        const code = await new Promise<number | null>((resolve, reject) => {
          child.on("error", reject);
          child.on("close", resolve);
        });
        const versions = NodePath.join(root, "home/runtime/versions");
        if (fail) {
          expect(code).not.toBe(0);
          expect(output).toContain("500");
          expect(output).not.toContain("100%");
          expect(output).not.toContain("Installed iglo.code");
          expect(await NodeFSP.readdir(versions)).toEqual([]);
        } else {
          expect(code).toBe(0);
          expect(sawPartialProgress).toBe(true);
          expect(output).toContain("100%");
          expect(output).toContain("0.1 / 0.1 MB");
          expect(output).toContain("Installed iglo.code 1.2.3");
          expect(
            await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
          ).toBe("1.2.3\n");
          expect(
            NodeChildProcess.execFileSync(NodePath.join(root, "bin/iglo.code"), ["--version"], {
              encoding: "utf8",
            }).trim(),
          ).toBe("t3 v1.2.3");
          expect(await NodeFSP.readdir(versions)).toEqual([version]);
          expect(
            await NodeFSP.readFile(NodePath.join(root, "home/runtime/launchers"), "utf8"),
          ).toBe(`${NodePath.join(root, "bin/iglo.code")}\n`);
        }
      } finally {
        if (child.exitCode === null) child.kill();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("installer release selection", () => {
  it.each([
    ["FreeBSD", "x86_64"],
    ["Linux", "riscv64"],
    ["Linux", "i686"],
  ])("rejects unsupported hosts before downloading (%s/%s)", async (platform, arch) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-platform-"));
    try {
      await NodeFSP.writeFile(
        NodePath.join(root, "uname"),
        `#!/bin/sh\ncase "$1" in -s) echo '${platform}';; -m) echo '${arch}';; esac\n`,
        { mode: 0o755 },
      );
      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [NodePath.join(import.meta.dirname, "install.sh")],
        {
          env: { ...process.env, PATH: root, IGLO_CODE_HOME: NodePath.join(root, "home") },
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "supported targets: darwin-arm64, darwin-x64, linux-x64, linux-arm64",
      );
      expect(await NodeFSP.readdir(root)).toEqual(["uname"]);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["0", "darwin-x64"],
    ["1", "darwin-arm64"],
  ])("picks the Intel Mac archive unless Rosetta translates (%s)", async (translated, target) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-darwin-"));
    try {
      const stubs: ReadonlyArray<readonly [string, string]> = [
        ["uname", `case "$1" in -s) echo Darwin;; -m) echo x86_64;; esac`],
        ["sysctl", `echo ${translated}`],
        // An empty SHA256SUMS: the installer then names the archive it looked for.
        ["curl", "printf 200"],
      ];
      for (const [name, body] of stubs) {
        await NodeFSP.writeFile(NodePath.join(root, name), `#!/bin/sh\n${body}\n`, {
          mode: 0o755,
        });
      }
      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [NodePath.join(import.meta.dirname, "install.sh")],
        {
          env: {
            ...process.env,
            PATH: `${root}:/usr/bin:/bin`,
            IGLO_CODE_HOME: NodePath.join(root, "home"),
            IGLO_CODE_VERSION: "1.2.3",
          },
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`has no release archive for ${target}`);
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("reports missing fork artifacts without proposing an upstream npm install", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-fork-"));
    try {
      await NodeFSP.writeFile(
        NodePath.join(root, "curl"),
        '#!/bin/sh\nprintf "%s\\n" "$@" > "$T3_INSTALL_REQUEST_LOG"\nprintf 404\n',
        { mode: 0o755 },
      );
      const requestLog = NodePath.join(root, "request");
      const result = NodeChildProcess.spawnSync(
        "/bin/sh",
        [NodePath.join(import.meta.dirname, "install.sh")],
        {
          env: {
            ...process.env,
            PATH: `${root}:/usr/bin:/bin`,
            IGLO_CODE_HOME: NodePath.join(root, "home"),
            IGLO_CODE_VERSION: "1.2.3",
            IGLO_CODE_RELEASE_BASE_URL: "",
            T3_INSTALL_REQUEST_LOG: requestLog,
          },
          encoding: "utf8",
        },
      );
      expect(result.status).toBe(1);
      expect(await NodeFSP.readFile(requestLog, "utf8")).toContain(
        "https://github.com/iglo-tech/iglo.code/releases/download/v1.2.3/SHA256SUMS",
      );
      expect(result.stderr).toContain("choose an available fork release");
      expect(result.stderr).not.toContain("npm install");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});
/** The launcher install.sh, `iglo.code install`, and `iglo.code update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "1.2.3", 1],
    ["nightly", "1.2.4-nightly.20261020.200", 0],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s in minified releases after %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-index-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const body =
        url.pathname === "/iglo-tech/iglo.code/releases/latest" &&
        request.headers.accept === "application/json"
          ? { tag_name: "v1.2.3" }
          : url.pathname === "/repos/iglo-tech/iglo.code/releases"
            ? {
                "1": nightlies,
                "2": [{ tag_name: "v1.2.4-preview.20261019.50" }, { tag_name: "v1.2.3" }],
              }[url.searchParams.get("page") ?? ""]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      response.end(JSON.stringify(body ?? []));
    });
    try {
      // An existing completed install isolates release resolution from archive downloads.
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await NodeFSP.writeFile(NodePath.join(target, "iglo.code"), "#!/bin/sh\n", { mode: 0o755 });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(installer, source.replace(/https:\/\/(api\.)?github\.com/g, origin));
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              IGLO_CODE_VERSION: "",
              IGLO_CODE_CHANNEL: channel,
              IGLO_CODE_HOME: NodePath.join(root, "home"),
              IGLO_CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // A wrong version must fail here instead of downloading a real release.
              IGLO_CODE_RELEASE_BASE_URL: origin,
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed iglo.code ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the iglo.code command step runs. */
async function installOver(input: {
  readonly script: "install.sh";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  const binary = "iglo.code";
  await NodeFSP.writeFile(NodePath.join(target, binary), "", { mode: 0o755 });
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const result = NodeChildProcess.spawnSync("sh", [installer], {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      IGLO_CODE_CHANNEL: "",
      IGLO_CODE_VERSION: "1.2.3",
      IGLO_CODE_HOME: input.home,
      IGLO_CODE_INSTALL_BIN_DIR: input.binDir,
      IGLO_CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "install.sh iglo.code command",
  () => {
    it("replaces only this home's own launchers and prints a PATH command", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-link-"));
      try {
        const home = NodePath.join(root, "home");
        const binDir = NodePath.join(root, "bin");
        const link = NodePath.join(binDir, "iglo.code");
        await NodeFSP.mkdir(binDir, { recursive: true });

        await NodeFSP.writeFile(link, "#!/bin/sh\necho mine\n");
        const foreign = await installOver({ script: "install.sh", home, binDir });
        expect(foreign.code).not.toBe(0);
        expect(foreign.output).toContain(`another iglo.code is already at ${link}`);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
        // Not even from inside the versions folder, where `.` would resolve into it.
        const fromVersions = await installOver({
          script: "install.sh",
          home,
          binDir,
          cwd: foreign.target,
        });
        expect(fromVersions.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

        // A link that only looks like it points into versions (join() would normalize the ..).
        await NodeFSP.rm(link);
        await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(home, "other/iglo.code"), "#!/bin/sh\n");
        await NodeFSP.symlink(`${home}/runtime/versions/../../other/iglo.code`, link);
        const climbing = await installOver({ script: "install.sh", home, binDir });
        expect(climbing.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/iglo.code`);

        // Only `<version>/iglo.code` counts, not another program inside a version.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), link);
        const sibling = await installOver({ script: "install.sh", home, binDir });
        expect(sibling.code).not.toBe(0);
        expect(await NodeFSP.readlink(link)).toBe(
          NodePath.join(home, "runtime/versions/1.0.0/helper"),
        );

        // An upgrade over an older version's link, written through a symlinked T3 home.
        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/iglo.code"), link);
        await NodeFSP.symlink(home, NodePath.join(root, "alias"));
        const upgrade = await installOver({
          script: "install.sh",
          home: NodePath.join(root, "alias"),
          binDir,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
        });
        expect(upgrade.code, upgrade.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/iglo.code")),
        );
        expect(upgrade.output).toContain(
          `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
        );

        // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
        const noShell = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
        });
        expect(noShell.code, noShell.output).toBe(0);
        expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

        // Its folder on PATH with a trailing slash is still this iglo.code, not another one.
        const slashed = await installOver({
          script: "install.sh",
          home,
          binDir,
          env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
        });
        expect(slashed.code, slashed.output).toBe(0);
        expect(slashed.output).toContain("Run iglo.code to use iglo.code here");

        // A relative folder is made absolute, so the PATH command never follows the working directory.
        const relative = await installOver({
          script: "install.sh",
          home,
          binDir: "bin",
          cwd: root,
          env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
        });
        expect(relative.code, relative.output).toBe(0);
        expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

        // A launcher script someone edited is theirs now.
        const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/iglo.code"))}# mine\n`;
        await NodeFSP.writeFile(link, edited);
        const overEdited = await installOver({ script: "install.sh", home, binDir });
        expect(overEdited.code).not.toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

        await NodeFSP.rm(link);
        await NodeFSP.symlink(NodePath.join(home, "bin/iglo.code"), link);
        const overDesktop = await installOver({
          script: "install.sh",
          home: `${home}//`,
          binDir: `${binDir}/`,
        });
        expect(overDesktop.code, overDesktop.output).toBe(0);
        expect(await NodeFSP.readFile(link, "utf8")).toBe(
          launcherScript(NodePath.join(home, "runtime/versions/1.2.3/iglo.code")),
        );
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });

    // regression: #67749
    it("expands a home-relative IGLO_CODE_HOME the way the server does", async () => {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "iglo-install-tilde-"));
      try {
        const cwd = NodePath.join(root, "cwd");
        const binDir = NodePath.join(root, "bin");
        await NodeFSP.mkdir(cwd);
        const installed = await installOver({
          script: "install.sh",
          home: NodePath.join(root, "iglo-data"),
          binDir,
          cwd,
          env: { HOME: root, IGLO_CODE_HOME: "~/iglo-data" },
        });
        expect(installed.code, installed.output).toBe(0);
        expect(await NodeFSP.readFile(NodePath.join(binDir, "iglo.code"), "utf8")).toBe(
          launcherScript(NodePath.join(installed.target, "iglo.code")),
        );
        expect(await NodeFSP.readdir(cwd)).toEqual([]);
      } finally {
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer archive", () => {
  it.each([
    ...["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum, cache: "empty" })),
    ),
    { homeName: "home", validChecksum: true, cache: "missing binary" },
    { homeName: "home", validChecksum: true, cache: "non-executable binary" },
  ])(
    "installs with $cache in $homeName and valid checksum $validChecksum",
    async ({ homeName, validChecksum, cache }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `iglo.code-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "cat",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "iglo.code"),
            "#!/bin/sh\necho 't3 v1.2.3'\n",
            { mode: 0o755 },
          );
          if (cache !== "empty") {
            const cached = NodePath.join(home, "runtime", "versions", version);
            await NodeFSP.mkdir(cached, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(cached, ".install-complete"), `${version}\n`);
            if (cache === "non-executable binary")
              await NodeFSP.writeFile(NodePath.join(cached, "iglo.code"), "#!/bin/sh\n", {
                mode: 0o644,
              });
          }
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    IGLO_CODE_VERSION: version,
                    IGLO_CODE_HOME: home,
                    IGLO_CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    IGLO_CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/iglo.code"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("t3 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed iglo.code");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});
