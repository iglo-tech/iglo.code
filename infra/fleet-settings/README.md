# Fleet settings

Run one workerd instance on a dedicated Linux host in your tailnet. It stores two SQLite
Durable Objects on local disk. The browser only talks to its iglo.code server. No iglo.code
server needs to remain online for the others to save settings.

## Install

Use a persistent disk, systemd, a signed-in Tailscale node with HTTPS enabled, and
[workerd](https://workerd.dev/) with Wrangler config support. Tested with
`1.20261216.1` on Debian 13 amd64. Install the executable at `/usr/local/bin/workerd`.
From this directory, as root, run the following commands on the dedicated host.

```sh
install -d /opt/iglo-fleet
install -m 0644 worker.js wrangler.jsonc /opt/iglo-fleet/
install -m 0644 iglo-fleet.service /etc/systemd/system/
(umask 077 && touch /etc/iglo-fleet.env)
chmod 0600 /etc/iglo-fleet.env
```

Set `HOST_TOKENS` in the environment file to a single-quoted JSON object. Use a unique
random token per host, such as a separate `openssl rand -hex 32` result for each entry.
Choose stable names using lower-case letters, digits and hyphens. The name identifies
the private settings record even if the machine changes its display name.

```text
HOST_TOKENS='{"workstation":"<workstation-token>","laptop":"<laptop-token>"}'
```

```sh
systemctl daemon-reload
systemctl enable --now iglo-fleet
tailscale serve --bg --https=443 http://127.0.0.1:8787
tailscale serve status
```

Keep Serve private to the tailnet. Restrict access to the fleet in the tailnet policy.
Verify that `GET /health` returns HTTP 200 and an unauthenticated `POST /v1/settings`
returns HTTP 401 over HTTPS.

## Enroll a server

Place `fleet.json` in the server home beside the userdata directory. Use mode 0600 and
the account running the server. Copy the HTTPS origin from Serve without a trailing slash.
Only the corresponding server should receive each token. Invalid enrollment files stop
startup. Correct or remove the file before starting the server again.

```json
{ "url": "https://settings.example.ts.net", "token": "<workstation-token>" }
```

Start the server whose settings should win the initial import first. Then start the
others. Each server fills missing keys only, and only with values that differ from the
defaults. If a later server had its own value for a key that is already set, the central value
replaces it and the old one is kept in `userdata/fleet-replaced-settings.json`. Open an existing browser profile with
settings write access to import its non-default preferences. Once confirmed, the
browser clears the old settings record. The theme is cached for page startup. Clients
without write access can adjust preferences for their current session only. Microphone and GPU
identifiers belong to the host. A browser profile shares its name and ID across the fleet
while its cookies stay local.

Every enrolled host can write shared keys and its own private keys. Only enroll
equally trusted servers. Select a connected machine in Settings to manage its
accounts and access with the usual permissions. Account labels, colors, enablement
and usage access apply to existing instances of the same driver. Credentials, executable
configuration, sign-in sessions, project overrides and scripts remain on the host.

Changes are confirmed by the central service. Concurrent edits to different keys
survive. For the same key the last committed write wins, including for whole lists
and maps. Other servers check for revisions every five seconds. During an outage
they keep the last local snapshot and reject changes to synchronized keys. Retry
failed saves after recovery. An access restriction such as disabling tailnet trust can
still take effect locally during an outage. On reconnection the stricter value wins.
Use the host’s authorized settings panel to relax a restriction while connected.
During rolling upgrades each server skips individual values it cannot decode.
Development servers with a Vite URL skip enrollment.

## Maintain

Back up `/var/lib/iglo-fleet` and the protected environment file together with the
service stopped. Restore with the service stopped and retain file ownership. Restart
the enrolled servers after restoring an older snapshot. To revoke access, remove
the host from `HOST_TOKENS` and restart the service. To rotate a token, keep the same
host name and replace its token on both sides. Remove the server's `fleet.json`
and restart that server to return to its local snapshot.

## Bots API

To upgrade an existing installation, replace `worker.js` and `wrangler.jsonc` together
in `/opt/iglo-fleet` and run `systemctl restart iglo-fleet`. The v2 migration adds
the SQLite `Bots` object alongside `Fleet`. Settings, tokens and the data directory
stay in place.

Every enrolled host can read and write the same bot definitions, thread mappings
and attention cards. Send `Authorization: Bearer <token>` and JSON bodies up to
512 KiB. Each successful write advances one shared Bots `version`. Poll with the
last version for the same filters to receive `{ "version": 7, "unchanged": true }`
when nothing has changed. Times are Unix milliseconds.

| Request                                  | Behavior                                                                                                                                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/bots?includeArchived=0`         | List bots with open and later counts. Use `1` to include archived bots.                                                                                                                            |
| `POST /v1/bots`                          | Save by `id` or generate a UUID. Supply a unique lowercase `slug` and `name`. Optional fields are `projectRepo`, `defaultEnvironmentId`, `memoryPath`, `brief` and `models` (object up to 16 KiB). |
| `POST /v1/bots/:id/archive`              | Set `archived` to true or false.                                                                                                                                                                   |
| `GET /v1/bots/:id/threads?status=active` | List newest updates first. Also accepts `closed` or `all`.                                                                                                                                         |
| `POST /v1/bots/:id/threads`              | Register or update `environmentId`, `threadId`, `title`, optional `summary` and `status` (defaults to active). Set `ensureOnly` to true to leave an existing thread unchanged.                     |
| `GET /v1/cards?status=open`              | Filter by optional `botId` and `sinceVersion`. Status also accepts `later`, `answered`, `dismissed` or `all`. Blockers come first, then decisions, questions, replies and done cards.              |
| `POST /v1/cards`                         | Supply `botId`, `environmentId`, `threadId`, `kind`, `title` and `body`. Optionally include `dedupeKey`, up to 30 `items` and `selectionMode` (single, multi or none). Registers missing threads.  |
| `POST /v1/cards/:id/status`              | Set `status` to open, later or dismissed. Reopen deferred or dismissed cards with open.                                                                                                            |
| `POST /v1/cards/:id/answer`              | Send an `answer` object with optional `selectedOptionIds`, `itemComments`, `freeText` and `action` (submit, ack or decline).                                                                       |
| `POST /v1/cards/:id/enrich`              | Append `action` (explain, describe, recommend or visualize), optional `itemId`, `format` (markdown, or html for visualize) and `content`. Keeps the latest 20 entries.                             |

Deploy the updated worker before enabling replies on servers. The Bots object upgrades older card tables transactionally without changing the inbox version. Informational `reply` and completed `done` cards require `selectionMode: "none"` (the default for both) and reject options. The server records the request timestamp in `verifiedFor` only after a successful completion check. A guarded post or close with a stale `expectedVersion` returns 409.

Use one `option` item per choice and put its details in the description. Use
`point` items for standalone facts or omit items for a simple message. Mixing
the two kinds on a new or updated card returns 400. Older mixed cards can
still be read and answered.

Cards with status `later` are snoozed. Send an optional future `snoozedUntil`
(Unix milliseconds) with that status. Null or omitted means indefinitely,
including existing cards. Responses include nullable `snoozedAt` and
`snoozedUntil` in the same units. The next read or write reopens due cards
and advances the version before checking `sinceVersion`.

Reusing a key for the same bot, environment and thread updates an open or later
card in place, preserving its status and enrichments. Check `created` in the reply.
A thread listing includes `lastReportVersion`, the Fleet version of the worker's
last explicit card post, repost or thread closure. It starts at zero for existing
threads. Answers, card status changes, enrichments and server-generated fallback
cards (`automaticResult`) leave it unchanged. Use `preserveStatus` for a summary
edit so a previously closed thread stays closed without recording another closure.

Deploy the Fleet worker before the servers to distinguish concurrent requests on a
single thread. Servers supply `reportRunId` when posting a card or closing a thread.
Repeat that query parameter on the thread listing for a run and its continuations.
`runReports` gives the latest version for each matching run on each environment and
thread. A null run ID denotes an untagged report from an older sender.
`untaggedReportAt` tracks its time independently of later card status changes. Check each
source separately when a completion covers several requests. `runReportVersion` remains
the maximum of these versions, or zero. Older workers with only thread-wide or
timestamp information cannot distinguish overlapping requests reliably.

A closed card frees the key for an explicit post. Retrying an automatic result
returns the original card even after dismissal or acknowledgement.
A conflicting reopen, duplicate answer or thread
owned by another bot returns 409. Invalid input returns 400, invalid credentials
401, missing records 404 and oversized bodies 413.
