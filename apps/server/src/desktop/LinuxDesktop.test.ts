import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ProcessRunner from "../processRunner.ts";
import * as LinuxDesktop from "./LinuxDesktop.ts";

it.effect("an unsupported host never uses an inherited display or starts any process", () =>
  Effect.gen(function* () {
    const host = yield* LinuxDesktop.LinuxDesktop;
    expect((yield* host.start.pipe(Effect.flip)).reason).toBe("unsupported");
  }).pipe(
    Effect.provide(LinuxDesktop.layer),
    Effect.provideService(HostProcess.Environment, { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () => Effect.die("unexpected process"),
    }),
    Effect.provide(NodeServices.layer),
  ),
);
