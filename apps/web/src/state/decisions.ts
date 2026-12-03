import { environmentAtomList } from "./environmentAtomList";
import { serverEnvironment } from "./server";

/** Fork: each connected environment's live decision queue, for the Inbox. */
export const decisionsListAtom = environmentAtomList("web-decisions-list", (environmentId) =>
  serverEnvironment.decisionsLive({ environmentId, input: {} }),
);
