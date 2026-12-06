import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { connectionAtomRuntime } from "../connection/runtime";

const projectStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:memory:project-status",
  tag: WS_METHODS.memoryGetProjectStatus,
  staleTimeMs: 30_000,
  idleTtlMs: 5 * 60_000,
});

export const memoryEnvironment = {
  status: createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
    label: "environment-data:memory:status",
    tag: WS_METHODS.memorySubscribeStatus,
  }),
  projectStatus,
  install: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:memory:install",
    tag: WS_METHODS.memoryInstall,
  }),
  update: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:memory:update",
    tag: WS_METHODS.memoryUpdate,
  }),
  remove: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:memory:remove",
    tag: WS_METHODS.memoryRemove,
  }),
  cancelInstall: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:memory:cancel-install",
    tag: WS_METHODS.memoryCancelInstall,
  }),
  initProject: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-data:memory:init-project",
    tag: WS_METHODS.memoryInitProject,
    onSettled: ({ environmentId, input }, registry) =>
      Effect.sync(() => registry.refresh(projectStatus({ environmentId, input }))),
  }),
};
