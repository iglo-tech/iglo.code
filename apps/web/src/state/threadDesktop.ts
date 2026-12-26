import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { connectionAtomRuntime } from "../connection/runtime";

export const watchThreadDesktop = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "thread-desktop:watch",
    tag: WS_METHODS.subscribeThreadDesktop,
    idleTtlMs: 0,
  },
);

export const controlThreadDesktop = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "thread-desktop:control",
  tag: WS_METHODS.desktopControl,
});
