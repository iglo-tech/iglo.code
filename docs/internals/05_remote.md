# Remote environments

## Reach is loopback or Tailscale Serve (fork)

- The server binds loopback only and ignores a non-loopback `--host` with a warning. The only remote
  route is Tailscale Serve HTTPS, which changes the route and never the execution model.
- [DirectEndpoints](../../apps/server/src/environment/DirectEndpoints.ts) advertises just that URL, found by
  probing the MagicDNS name rather than trusting `IGLO_CODE_TAILSCALE_SERVE`, since `pair` can publish
  Serve without the service.
- Clients silently drop saved and learned routes that are neither https nor loopback, and SSH routes.
  The wire schema still accepts the `lan` endpoint kind. Upstream's LAN, SSH-route and
  [T3 Connect](06_t3-connect.md) code is stripped or disabled on each sync
  ([fork differences](../../.agents/skills/sync-upstream/fork-differences.md)).
- Tailscale supplies an endpoint and the environment decides who gets in. It admits the
  [owner's own devices](04_environment-auth.md#non-standard-principals) and pairs everyone else.
- The server uses [SSH commands](../../packages/ssh/src/command.ts) only for remote device hosts.

## The web client is a client

Each server serves the web client. The browser stores its connection catalog and connects directly to
every environment. No server proxies another's traffic, so a page loaded over HTTPS cannot reach a
plain HTTP backend.

## Identity

Verify environment identity before sending credentials. Routes and repository matches are hints.
Never downgrade HTTPS or fall back to loopback. Changing the route set revokes PR routing trust.
Reordering preserves it. Keep [identity repair state](../../apps/server/src/environment/ServerEnvironment.ts)
across competing initializers.

## Peer links

- **One link serves both directions (fork).** After the forward sign-in to the target's `/mcp` as an
  ordinary OAuth client, the linking environment mints a one-time peer-link code and offers it over
  `/api/peer-links/reciprocal` ([PeerLinks](../../apps/server/src/peer/PeerLinks.ts)). First-party callers
  always send `reciprocal: true`. Unset on the wire still means one way for older clients. The accepting
  side passes `false` so offers never loop, and a failed offer revokes its code.
- **Every link made here is full access (fork).** Any caller's `access` is ignored, though clients
  still send it because older servers require it. Only an accepted reciprocal offer and stored rows
  keep an older version's lower access. A managed `maxRuntimeMode` caps what the link's agents may start
  without refusing the link, and that machine mints no link-pairing code
  ([PeerClientPairing](../../apps/server/src/peer/PeerClientPairing.ts)).
- Offer only addresses the peer's `peerOrigin` accepts: MagicDNS names probed to answer as this
  environment ([OwnLinkOrigins](../../apps/server/src/peer/OwnLinkOrigins.ts)), never bare 100.64.0.0/10.
  A Serve name's first request issues its certificate, which can take tens of seconds, so that
  self-probe has its own long budget.
- **Links are re-checked and trade addresses (fork).** `PeerLinks.check` calls `/api/peer-links/origins`
  with the link's token. A refusal sets `last_error`, an answer clears it, silence changes nothing.
  Rows grow only with tailnet names, since an announced public host would hold a token's destination
  for good. Pushed addresses join only a row bound to the calling session, and the answer never says
  what came of them.
- **Forget is two teardowns.** Each hop fires only when a row was removed, so the hops stop. A row's
  `peer_session_id` names the one session that may forget it, so an impostor pays with its own revocation.
- **The declared id is only a claim.** It rides the OAuth registration as `software_version` and is
  signed into the session (`peid`). The accept path never moves an existing row. Whoever you gave a
  pairing code to still gets full access under the id it claims.
- **Devices follow links (fork).** The web client joins every machine its connected machines link to
  ([LinkedEnvironmentsAutoConnect](../../apps/web/src/components/LinkedEnvironmentsAutoConnect.tsx)), so
  client pairing must stay available on every link. Each browser remembers what it joined that way and
  what the user removed, and drops a joined machine once no machine it holds reaches it. One tab
  (a held Web Lock) acts for the device.

- [Peer calls](../../apps/server/src/peer/PeerLinks.ts) intersect `T3-Mode-Limit` with the target's grant.
  Namespace retry keys by caller because callers share one target session.
- Below Full access, preserve [linkOrigin](../../apps/server/src/mcp/linkOrigin.ts) through forks,
  children and spawns. Only same-origin threads may be changed. No project, settings, schedule
  or link changes. Skip setup and layout commands. Refuse launches requiring a layout.
  Even Full access needs [layout approval](04_environment-auth.md#non-standard-principals).
- A captain's takeover of a linked thread never moves the thread. It is two records, one on each
  machine, joined by a `claimId`. [One attempt](../../apps/server/src/peer/CaptainClaims.ts): a
  failed takeover is undone once and reported, with no retries or recovery. The thread's user can
  always release it with the captain's machine off or unlinked.
- Keep thread relay read-only. Only Full access can mint client pairing on the target.
  Enforce it there. Keep pairing human-triggered and check every delegated scope for new links.

## Route traps

- Pairing URLs keep the secret in the fragment, which never reaches a server in a request, and strip
  it from history. A query parameter would disclose it to whatever origin serves the page.
- Negotiate capabilities across versions. See [updates](07_server-updates.md).
