import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Fiber from "effect/Fiber";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ResourceMonitorBinary from "../resourceTelemetry/ResourceMonitorBinary.ts";
import * as HostHealthCollector from "./HostHealthCollector.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const SENSORS_OUTPUT = JSON.stringify({
  temperatures: [
    { label: "PMU tdie1", celsius: 41.24 },
    { label: "PMU tdie2", celsius: 44.5 },
  ],
  fans: [],
});

// A collector on a fake host that records every disk query it makes.
const makeDiskHost = (
  platform: "linux" | "darwin",
  tables: {
    readonly mountinfo?: string;
    readonly mount?: string;
    readonly stuck?: ReadonlyArray<string>;
    readonly stuckDf?: boolean;
  },
) => {
  const statfsCalls: string[] = [];
  const dfCalls: string[][] = [];
  const stuckProbes = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
  let stuckCount = 0;
  const notFound = PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method: "read",
  });
  const collector = Layer.build(
    HostHealthCollector.layer.pipe(
      Layer.provide(ResourceMonitorBinary.layer),
      Layer.provide(ServerConfig.layerTest("/nowhere", "/nowhere")),
      Layer.provideMerge(
        FileSystem.layerNoop({
          readFileString: (path) =>
            path === "/proc/self/mountinfo"
              ? Effect.succeed(tables.mountinfo ?? "")
              : Effect.fail(notFound),
          readDirectory: () => Effect.fail(notFound),
          exists: () => Effect.succeed(false),
          makeDirectory: () => Effect.void,
        }),
      ),
      Layer.provide(Path.layer),
    ),
  ).pipe(
    Effect.map(Context.get(HostHealthCollector.HostHealthCollector)),
    Effect.provideService(HostResources.HostSystemProbes, {
      ...HostResources.HostSystemProbes.defaultValue(),
      statfs: (path) => {
        statfsCalls.push(path);
        if (!tables.stuck?.includes(path)) {
          return Promise.resolve({ blocks: 1000, bsize: 4096, bfree: 600, bavail: 500 });
        }
        stuckProbes[stuckCount++]?.resolve();
        return new Promise(() => {});
      },
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
      ...ChildProcessSpawner.make(() => Effect.die("unexpected spawn")),
      string: (command) =>
        Effect.suspend(() => {
          if (command._tag !== "StandardCommand") return Effect.succeed("");
          if (command.command === "df") {
            dfCalls.push(command.args.map(String));
            // A process in uninterruptible sleep cannot be killed.
            if (tables.stuckDf) {
              stuckProbes[0].resolve();
              return Effect.uninterruptible(Effect.never);
            }
          }
          return Effect.succeed(command.command === "/sbin/mount" ? (tables.mount ?? "") : "");
        }),
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))),
      ),
    ),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.Environment, {}),
  );
  const stuckStarted = stuckProbes.map((probe) => probe.promise);
  return { collector, statfsCalls, dfCalls, stuckStarted };
};

describe("HostHealthCollector", () => {
  // regression: `statfs` on an rclone mount with no network kept the laptop from suspending.
  it.effect.skipIf(windowsHost)("never queries network or FUSE mounts on linux", () =>
    Effect.gen(function* () {
      const host = makeDiskHost("linux", {
        mountinfo: [
          "1 0 259:2 / / rw shared:1 - ext4 /dev/nvme0n1p2 rw",
          "2 1 0:50 / /home/u/gdrive rw - fuse.rclone gdrive: rw",
          "3 1 0:51 / /home/u/bucket rw - fuse.s3fs s3fs rw",
          "4 1 0:52 / /mnt/nas rw - nfs4 nas:/export rw",
          "5 4 8:1 / /mnt/nas/usb rw - ext4 /dev/sda1 rw",
          "6 1 8:17 / /mnt/windows rw - fuseblk /dev/sdb1 rw",
          "7 1 0:53 / /tank rw - zfs tank rw",
          "8 1 8:33 / /mnt/failing rw - ext4 /dev/sdc1 rw",
          "9 1 0:54 / /run/user/1000 rw - tmpfs tmpfs rw",
          "10 7 0:53 / /srv/tank-bind rw - zfs tank rw",
          "11 1 8:17 / /mnt/alias rw - fuseblk /dev/disk/by-uuid/abc rw",
          "12 1 8:49 / /mnt/covered rw - ext4 /dev/sdd1 rw",
          "13 12 0:55 / /mnt/covered rw - cifs //nas/share rw",
          "14 1 0:56 / /mnt/vm rw - vboxsf shared rw",
          "15 14 8:65 / /mnt/vm/disk rw - ext4 /dev/sde1 rw",
        ].join("\n"),
        stuck: ["/mnt/failing"],
      });
      const collector = yield* host.collector;

      const sample = yield* Effect.forkChild(collector.collect);
      yield* Effect.promise(() => host.stuckStarted[0]!);
      yield* TestClock.adjust("3 seconds");
      const first = yield* Fiber.join(sample);
      assert.deepStrictEqual(
        first.disks.map((disk) => [disk.mountPoint, disk.usedPercent]),
        [
          ["/", 40],
          ["/mnt/alias", 40],
          ["/tank", 40],
        ],
      );
      yield* TestClock.adjust("2 minutes");
      yield* collector.collect;

      assert.deepStrictEqual(host.statfsCalls, [
        "/",
        "/tank",
        "/mnt/alias",
        "/mnt/failing",
        "/",
        "/tank",
        "/mnt/alias",
      ]);
      assert.deepStrictEqual(host.dfCalls, []);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("stops probing once two mounts are stuck", () =>
    Effect.gen(function* () {
      const host = makeDiskHost("linux", {
        mountinfo: [
          "1 0 0:40 / /tank rw - zfs tank rw",
          "2 1 0:41 / /tank/a rw - zfs tank/a rw",
          "3 1 0:42 / /tank/b rw - zfs tank/b rw",
        ].join("\n"),
        stuck: ["/tank", "/tank/a", "/tank/b"],
      });
      const collector = yield* host.collector;
      const sample = yield* Effect.forkChild(collector.collect);
      for (const started of host.stuckStarted) {
        yield* Effect.promise(() => started);
        yield* TestClock.adjust("3 seconds");
      }
      yield* Fiber.join(sample);
      yield* TestClock.adjust("2 minutes");
      yield* collector.collect;

      assert.deepStrictEqual(host.statfsCalls, ["/tank", "/tank/a"]);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("gives macOS df only local mount points", () =>
    Effect.gen(function* () {
      const host = makeDiskHost("darwin", {
        mount: [
          "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
          "devfs on /dev (devfs, local, nobrowse)",
          "/dev/disk3s6 on /System/Volumes/VM (apfs, local, noexec, journaled, nobrowse)",
          "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
          "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
          "//u@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by u)",
          "nas:/export on /Volumes/export (nfs, nodev, nosuid, mounted by u)",
          "gdrive: on /Users/u/gdrive (macfuse, local, nodev, nosuid, synchronous)",
          "/dev/disk4s1 on /Volumes/share/image (hfs, local, nodev, nosuid)",
          "/dev/disk5s1 on /Volumes/USB (exfat, local, nodev, nosuid)",
          "vault on /Volumes/vault (zfs, local, journaled)",
          "/dev/disk6s1 on /Volumes/Work (exfat, local, nodev, nosuid)",
          "//u@nas/work on /Volumes/Work (smbfs, nodev, nosuid, mounted by u)",
          "/dev/macfuse0 on /Volumes/sshfs (macfuse, local, nodev, nosuid)",
        ].join("\n"),
      });
      yield* (yield* host.collector).collect;

      assert.deepStrictEqual(host.dfCalls, [
        ["-Pk", "/", "/System/Volumes/Data", "/Volumes/USB", "/Volumes/vault"],
      ]);
      assert.deepStrictEqual(host.statfsCalls, []);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)("does not start another df while one is stuck", () =>
    Effect.gen(function* () {
      const host = makeDiskHost("darwin", {
        mount: "/dev/disk3s1s1 on / (apfs, local, journaled)",
        stuckDf: true,
      });
      const collector = yield* host.collector;
      const sample = yield* Effect.forkChild(collector.collect);
      yield* Effect.promise(() => host.stuckStarted[0]!);
      yield* TestClock.adjust("3 seconds");
      assert.deepStrictEqual((yield* Fiber.join(sample)).disks, []);
      yield* TestClock.adjust("2 minutes");
      yield* collector.collect;

      assert.strictEqual(host.dfCalls.length, 1);
    }).pipe(Effect.scoped),
  );

  // regression: the compiled CLI never found the bundled monitor, so macOS showed no temperatures.
  // Live clock: the collector's command timeouts must be able to fire around real subprocesses.
  it.live.skipIf(windowsHost)("reports darwin temperatures from the bundled monitor", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const installDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "iglo-code-host-health-",
      });
      const binaryDirectory = path.join(installDirectory, "resource-monitor", "darwin-arm64");
      const binaryPath = path.join(binaryDirectory, "iglo-code-resource-monitor");
      yield* fileSystem.makeDirectory(binaryDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        binaryPath,
        `#!/bin/sh\n[ "$1" = sensors ] && printf '%s\\n' '${SENSORS_OUTPUT}'\n`,
      );
      yield* fileSystem.chmod(binaryPath, 0o755);

      const collector = yield* HostHealthCollector.HostHealthCollector.pipe(
        Effect.provide(
          HostHealthCollector.layer.pipe(
            Layer.provide(ResourceMonitorBinary.layer),
            Layer.provide(ServerConfig.layerTest(installDirectory, installDirectory)),
            Layer.provide(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
                  ),
                ),
              ),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Architecture, "arm64"),
        Effect.provideService(HostProcess.Environment, {}),
        // A compiled CLI ships the monitor beside its executable.
        Effect.provideService(HostProcess.IsExecutable, true),
        Effect.provideService(HostProcess.ExecutablePath, path.join(installDirectory, "iglo.code")),
      );
      const snapshot = yield* collector.collect;

      assert.deepStrictEqual(
        snapshot.sensors.map(({ kind, label, value }) => ({ kind, label, value })),
        [{ kind: "temperature", label: "Power management", value: 44.5 }],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
