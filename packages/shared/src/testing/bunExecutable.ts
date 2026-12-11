// oxlint-disable effecttsgo/node-builtin-import -- one synchronous probe at module load, outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";

/** Absolute Bun path for tests that run the server CLI, which refuses Node; Vitest itself runs on Node. */
export const bunExecutable: string = NodeChildProcess.execFileSync(
  process.env.IGLO_CODE_BUN_EXECUTABLE ?? "bun",
  ["--print", "process.execPath"],
  { encoding: "utf8" },
).trim();
