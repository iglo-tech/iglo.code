# OpenCode

Install and authenticate OpenCode on the machine running your environment, then
enable it in **Settings > Providers**. See [provider setup](./install.md#providers).
iglo.code requires OpenCode 1.14.19 or newer, including when you connect an existing
OpenCode server.

## OpenCode 2

iglo.code supports OpenCode 2.0.18 and newer. It detects the version on its own, so
the same provider settings work for OpenCode 1.x and 2.x. OpenCode 1.x shows
**Limited support** in its provider settings.

OpenCode 2 is a separate package, `@opencode/cli`. To move from 1.x, install it
yourself, for example `npm install -g @opencode/cli`. Then refresh provider status.
iglo.code's update button updates whichever package you have installed. It never
switches a 1.x install to 2.x.

OpenCode 2 converts the shared OpenCode database to its own format the first time it
runs. Don't run OpenCode 1.x and 2.x side by side on the same machine. Threads you
started on 1.x continue on 2.x.

When you steer an active turn in OpenCode 2, iglo.code asks OpenCode to move blocking shell
commands and eligible Code Mode scripts to the background, so OpenCode can read your message while
the work continues. Queuing a message leaves the work in the foreground.

## Compaction

OpenCode compacts long conversations itself. On
OpenCode 2, change it under `compaction` in an OpenCode configuration file, such as
`opencode.json`: `auto` turns
automatic compaction on or off, `buffer` sets the token headroom, and `keep.tokens`
sets how much recent context stays. OpenCode 1.x configures compaction differently.
Send `/compact` to compact a thread yourself.

**Settings → Labs → Background compaction** prepares a summary before the context
fills up. Preparing a summary uses tokens even if you never need it. On OpenCode 1.x,
iglo.code prepares it in a copy of the session. On OpenCode 2.3.1 and newer, OpenCode
prepares it itself: the switch takes effect the next time iglo.code starts the OpenCode
server, leaves running sessions alone, and respects `compaction.background: false` and
`compaction.auto: false`. With a **Server URL**, configure background compaction on that
server instead. If iglo.code can't parse `OPENCODE_CONFIG_CONTENT` (for example an
unquoted `{env:CONFIG}` substitution), it passes the value on unchanged, so background
compaction can stay on with Labs off; set `compaction.background` to `false` in
OpenCode's configuration to disable it. On OpenCode 2.1.4 through 2.3.0 only OpenCode's
experimental `background_compaction` flag controls this.

## Local or external server

Leave **Server URL** empty to let iglo.code start OpenCode locally. A password in
provider settings applies to both that server and iglo.code's connection. With no
password setting, the local server uses `OPENCODE_SERVER_PASSWORD` from its
environment, and with neither iglo.code generates a password for it.

To use an existing OpenCode server, set **Server URL** and its password in provider
settings. iglo.code uses only that configured password for an external server; it
does not forward a local `OPENCODE_SERVER_PASSWORD`. If connection or version checks
fail, check the URL, credentials, and OpenCode version, then refresh provider status.

When **Server URL** points to a locally running server (such as `127.0.0.1`),
the update button upgrades its installed CLI. If that server is this machine's
OpenCode background service, iglo.code then restarts it on the new version. The URL
must use the service's own protocol, host, and port. For a service listening on
`0.0.0.0` use `127.0.0.1`, and for `[::]` use `[::1]`.

Restarting interrupts running turns, and the service then runs with iglo.code's
environment. Set any variables it needs with `opencode service set env <name> <value>`.

iglo.code does not restart any other server, including the background service
reached through `localhost`. That server can still report the previous version
until you restart it. For a loopback URL, iglo.code shows that restart requirement
instead of treating the CLI update as a failure.

iglo.code waits for a local server it started to recover after a lost connection.
You can stop the turn while it reconnects. If the server exits or an external
connection cannot be restored, send another prompt to resume the same OpenCode
session.

## Approvals

OpenCode follows the shared [permission modes](./permission-modes.md). **Auto** has
the same rules as **Supervised** because OpenCode has no AI approval reviewer.
Environment files such as `.env` and `.env.local` need approval in restricted
modes even though normal file reads do not; `.env.example` is allowed.

**Allow for workspace** applies to matching requests in other OpenCode sessions
using the same workspace. It is broader than the current thread, especially on a
shared external server. Use **Allow once** for a single request. Denying an action
does not stop the whole turn.

## Refresh models, commands, and skills

After changing an OpenCode login or configuration, use **Refresh provider status**
in **Settings > Providers** for that environment. Reconnecting also refreshes the catalog; periodic provider
health checks do not.

Credential changes are read on refresh. Native OpenCode configuration can remain
cached while the local helper is running. Let it sit for 30 seconds without model
refreshes or text-generation work, then refresh again to reload the files. Repeated
refreshes keep the helper alive. An external server may need its own reload or
restart before iglo.code can see configuration changes.

Models defined in a project's own `opencode.json` appear only in that project's
model picker, after iglo.code reads the project's catalog the first time the picker
opens there.

Existing threads keep their selected model and options even when it disappears
from the catalog. If OpenCode rejects that model, select an available one and retry.
