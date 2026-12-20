# Fleet settings

Run one workerd instance on a dedicated Linux host in your tailnet. It stores one SQLite
Durable Object on local disk. The browser only talks to its iglo.code server. No iglo.code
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
others. Each server fills missing keys only. Open an existing browser profile with
settings write access to import its non-default preferences. Once confirmed, the
browser clears the old settings record. The theme is cached for page startup. Clients
without write access can adjust preferences for their current session only. Microphone
identifiers belong to the host. A browser profile shares its name and ID across the fleet
while its cookies stay local.

Every enrolled host can write shared keys and its own private keys. Only enroll
equally trusted servers. Use Fleet on a directly connected machine to manage its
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
