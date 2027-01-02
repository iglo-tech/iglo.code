import { showBootError } from "./lib/bootError";
import { chunkLoadState, handleChunkLoadErrors } from "./lib/chunkReloadGuard";
import { captureInstallPrompt } from "./lib/installApp";

handleChunkLoadErrors();
captureInstallPrompt();

// Safari has no Symbol.dispose, so a lowered `using` finds no disposer there and throws.
for (const name of ["dispose", "asyncDispose"] as const) {
  if (!(name in Symbol)) {
    Object.defineProperty(Symbol, name, { value: Symbol.for(`Symbol.${name}`) });
  }
}

// Shared dev chunks need the React refresh preamble first. Catch failures before React mounts.
// The app's first tasks would hold back the saved view for seconds. It is worth a moment's wait.
export const boot = Promise.race([
  window.lastViewShown,
  new Promise((resolve) => setTimeout(resolve, 1_000)),
])
  .then(() => import("./main"))
  .then(({ startup }) => startup)
  .catch((error: unknown) => {
    if (!chunkLoadState.reloadScheduled) showBootError(error);
  });
