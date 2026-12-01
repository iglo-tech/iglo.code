import { describe, expect, it } from "@effect/vitest";

import { procNetClientUids } from "./TailnetTrust.ts";

const HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";

describe("procNetClientUids", () => {
  // 127.0.0.1:45338 -> 127.0.0.1:4773 is the proxy's end; the reverse row is this server's.
  const tcp = [
    HEADER,
    "   0: 0100007F:12A5 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1",
    "   1: 0100007F:B11A 0100007F:12A5 01 00000000:00000000 00:00000000 00000000     0        0 2 1",
    "   2: 0100007F:12A5 0100007F:B11A 01 00000000:00000000 00:00000000 00000000  1000        0 3 1",
  ].join("\n");

  it("finds the owner of the connecting socket", () => {
    expect(procNetClientUids([tcp], 0xb11a, 0x12a5)).toEqual([0]);
  });

  it("reports a local process that is not tailscaled", () => {
    const forged = tcp.replace(
      "01 00000000:00000000 00:00000000 00000000     0",
      "01 00000000:00000000 00:00000000 00000000  1001",
    );
    expect(procNetClientUids([forged], 0xb11a, 0x12a5)).toEqual([1001]);
  });

  it("ignores sockets that are not connected", () => {
    const closing = tcp.replace("0100007F:12A5 01", "0100007F:12A5 06");
    expect(procNetClientUids([closing], 0xb11a, 0x12a5)).toEqual([]);
  });

  it("reads IPv6 tables", () => {
    const tcp6 = [
      HEADER,
      "   0: 0000000000000000FFFF00000100007F:B11A 0000000000000000FFFF00000100007F:12A5 01 00000000:00000000 00:00000000 00000000     0        0 4 1",
    ].join("\n");
    expect(procNetClientUids(["", tcp6], 0xb11a, 0x12a5)).toEqual([0]);
  });
});
