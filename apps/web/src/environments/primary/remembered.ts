import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { browserLocalStorage } from "../../browserStorage";
import { isHostedStaticApp } from "../../hostedPairing";
import { getPairingTokenFromUrl } from "@t3tools/shared/remote";

const STORAGE_KEY = "iglo-code:primary-environment:v1";

/** The server behind this origin, as this browser last reached it with a valid session. */
const RememberedPrimary = Schema.Struct({ environmentId: EnvironmentId, label: Schema.String });
type RememberedPrimary = typeof RememberedPrimary.Type;
const RememberedPrimaryJson = Schema.fromJsonString(RememberedPrimary);
const decode = Schema.decodeUnknownOption(RememberedPrimaryJson);
const encode = Schema.encodeSync(RememberedPrimaryJson);

const readStored = Option.liftThrowable(() => browserLocalStorage().getItem(STORAGE_KEY));

/** The server this origin belongs to now, which pairing or a rejected session can change. */
export const readRememberedPrimary = (): RememberedPrimary | null =>
  Option.getOrNull(Option.flatMap(readStored(), decode));

let atStartup: RememberedPrimary | null | undefined;

/**
 * The server this page may open from its saved copy before anything answers. Decided once, so the
 * auth gate and the connection never disagree, and null where the page itself is about signing in:
 * those show nothing saved, and send their own requests on the session as soon as they mount.
 */
export function rememberedPrimaryAtStartup(): RememberedPrimary | null {
  if (atStartup === undefined) {
    const url = new URL(window.location.href);
    atStartup =
      window.desktopBridge !== undefined ||
      isHostedStaticApp(url) ||
      /^\/(?:pair|connect|connect-agent|approve-agent)\/*$/.test(url.pathname) ||
      getPairingTokenFromUrl(url) !== null
        ? null
        : readRememberedPrimary();
  }
  return atStartup;
}

/** Call only once the server accepted this browser's session on a connection to `primary`. */
export function rememberPrimary(primary: RememberedPrimary): void {
  const next = encode(primary);
  if (Option.getOrNull(readStored()) === next) return;
  try {
    browserLocalStorage().setItem(STORAGE_KEY, next);
  } catch {
    // Without storage the next page waits for the server, as it did before.
  }
}

/**
 * The saved copy is not this browser's to show, or not this server's. Starting over takes it off the
 * screen and keeps its data, which removing the environment from the running page would delete.
 */
export function discardRememberedPrimary(): void {
  browserLocalStorage().removeItem(STORAGE_KEY);
  window.location.reload();
}

export function __resetRememberedPrimaryForTests(): void {
  atStartup = undefined;
}
