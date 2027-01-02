# Connection runtime

The web client has one connection owner per environment in `packages/client-runtime`.

- Only the [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) retries transport.
  Reconnect over the last working route first, whatever the saved order, or a network the device has
  left delays every reconnect. Within an attempt, the [driver](../../packages/client-runtime/src/connection/driver.ts) tries a
  failed route once more, but only while silent routes are still being checked.
- Connect a better route before replacing a live one. On a network change, probe the live session
  and dial a replacement beside it at once. After suspension a socket can die silently, so a slow
  probe races a replacement too. A better route that connects beats one that is still dialing.
- Mobile browsers can stop timers in the background. Suspend retries unless
  [background work](../../packages/client-runtime/src/connection/backgroundUse.ts) still needs the host.
- Keep connection health separate from subscription freshness. HTTP renewal failures and
  in-flight uploads are independent of sockets. Restore subscriptions on reconnect.
  Never replay mutations automatically.
- Disconnect preserves drafts, credentials and caches. Explicit removal clears them.
  Upstream's cloud-account changes apply only to relay registrations and must never discard directly
  paired environments. Preserve explicit removals across refresh.
- A synced draft never deletes its uploads. Dropping a reference can mean the message is being sent, so the
  server only restarts the file's expiry and leaves removal to the sweep. New code that deletes pending uploads
  must ask `uploadsHeldByDrafts` first.
- Keep a draft item this client cannot open in `awaitedItems`. Leaving it out reads as removing it on every device.
- Exclude connecting or retrying `alwaysOn: false` machines from fleet waits when another host
  can connect. Keep explicit opens and blocked connections visible.
  Missing means always on for waits. Automatic downloads require explicit true.

- The web client lists the primary server from
  [memory](../../apps/web/src/environments/primary/remembered.ts) and checks its session afterwards.
  If the memory is wrong, reload instead of correcting the platform registration: removing a platform
  environment clears its cached threads and unsent drafts.
- Running the app's code takes a phone seconds, so the page first shows a
  [picture of the last chat](../../apps/web/src/lastView.ts) from an inline script. Only the remembered
  server may show it, so anything that forgets the server also hides the picture. No app code has run
  yet, so nothing can mask or check what it shows: leave out typed values, and drop it in broadcast mode.
  It sits in a sandboxed frame because in the page itself every style change of the app restyled it too.
- There is no service worker on purpose. It would only save the page's own three round trips (0.45 s at
  150 ms each), and the picture is up within a second without it. In return a stale worker could pin an
  old build.

## Replay and retention

Shell snapshots omit threads. Archive also emits `thread.removed`. Verify deletion before
destroying data or worktrees. Send ancestors before children or replace the chain with a snapshot.

Commit applied state, sequence and `eventLogId` together. Restores reuse sequence numbers.
Prevent cancelled or older scopes from overwriting newer data.

A subscription keeps a provider alive. [Background reads](../../packages/client-runtime/src/state/environmentThreads.ts)
use bounded HTTP. Skip active readers, wait for pending saves and check freshness at write time.
Preserve loaded history when refreshing the latest page.

## Compressed socket frames

A client with a zstd decoder offers it on the socket URL. The server then sends every RPC frame as
binary zstd ([`socketFrameCodec.ts`](../../packages/shared/src/socketFrameCodec.ts)). Any other
pairing of old and new peers keeps text frames and permessage-deflate.

- Keep the offer a URL parameter. Browsers cannot set upgrade headers, a tunnel can strip
  `Sec-WebSocket-Extensions`, and released servers echo the first `Sec-WebSocket-Protocol` offered,
  so an old server would seem to accept.
- Compress only RPC frames, never the connection below them. HTTP headers carry tokens, and sharing
  a window with content an attacker can influence would leak them through message sizes.
  RPC frames do share one window per socket, as permessage-deflate's context takeover does.
- Split into parts first, then compress each part, so one message still costs a slow link at most
  a part.
- A stream cannot skip a frame. One that fails to decode ends the socket, and zstd is not offered
  again until the app restarts.
- Desktop's own backend is on the same machine, so it ignores the offer.
