import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeSnapshot } from "../hostHealth/HostHealth.testkit.ts";
import * as HostHealthService from "../hostHealth/HostHealthService.ts";
import * as HostHealthCollector from "../hostHealth/HostHealthCollector.ts";
import * as HostHealthStore from "../hostHealth/HostHealthStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LocalJobRunner from "./LocalJobRunner.ts";
import * as LocalJobSandbox from "./LocalJobSandbox.ts";

const health = HostHealthService.layer.pipe(
  Layer.provide(
    Layer.succeed(HostHealthCollector.HostHealthCollector, {
      collect: Effect.succeed(makeSnapshot(0)),
    }),
  ),
  Layer.provide(HostHealthStore.layerMemory),
  Layer.provide(ProcessRunner.layer),
);
export const layerJobs = LocalJobRunner.layer.pipe(
  Layer.provide(LocalJobSandbox.layerCount),
  Layer.provide(ServerSettings.layerTest({ localJobs: { maxConcurrentJobs: 1 } })),
  Layer.provide(health),
  Layer.provide(NodeServices.layer),
);
