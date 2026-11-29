import { assert, it } from "@effect/vitest";

import { peerSessionHereIsFullAccess, type PeerSessionRow } from "./PeerLinks.ts";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const live: PeerSessionRow = {
  scopes: '["orchestration:read","orchestration:operate"]',
  expires_at: "2026-12-28T12:00:00.000Z",
  revoked_at: null,
  grant_subject: "mcp-approval:peer-link:full-access",
};

it("follows a peer only through a live full-access link session", () => {
  assert.isTrue(peerSessionHereIsFullAccess(live, NOW));
  // Linked from here only: no bound session.
  assert.isFalse(peerSessionHereIsFullAccess(undefined, NOW));
  assert.isFalse(
    peerSessionHereIsFullAccess({ ...live, revoked_at: "2026-11-28T11:00:00.000Z" }, NOW),
  );
  assert.isFalse(
    peerSessionHereIsFullAccess({ ...live, expires_at: "2026-11-28T11:59:59.000Z" }, NOW),
  );
  // Lower access levels share the operate scope; only the grant tells them apart.
  assert.isFalse(
    peerSessionHereIsFullAccess(
      { ...live, grant_subject: "mcp-approval:peer-link:auto-accept-edits" },
      NOW,
    ),
  );
  // Approved some other way, or before sessions recorded their grant: not trusted.
  assert.isFalse(peerSessionHereIsFullAccess({ ...live, grant_subject: null }, NOW));
  assert.isFalse(
    peerSessionHereIsFullAccess({ ...live, grant_subject: "mcp-approval:full-access" }, NOW),
  );
  assert.isFalse(peerSessionHereIsFullAccess({ ...live, scopes: '["orchestration:read"]' }, NOW));
});
