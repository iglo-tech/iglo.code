import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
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

describe("HostHealthCollector", () => {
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
