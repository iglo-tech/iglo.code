# Remote access

Use iglo.code from a phone or another computer while it runs on a different
machine. That machine must stay running and reachable while you work. Other
devices reach it over your local network, Tailscale, or an SSH port forward;
the web app is served by the iglo.code server itself.

## Set up access

On the host, run:

```bash
iglo.code up
```

It asks whether other devices on your local network may connect. On Linux and
macOS, it then runs iglo.code as a [background service](./background-service.md).
Run `iglo.code up` again to change your choice, and `iglo.code status` to see it.

`iglo.code up --lan` and `iglo.code up --no-lan` ask nothing, and `--yes` keeps
the current settings. Without a terminal, a needed restart runs without asking
and stops running agent turns. `iglo.code status --json` prints the settings for
scripts. For a server in a terminal, run `iglo.code serve --lan` instead.

With network access on, iglo.code accepts connections from your local network
and tailnet, so a pairing code is all that keeps other devices on them out. It
does not answer on public addresses.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from
its menu in **Settings → Environments**, run `iglo.code environment name "Big Box"` on the host,
or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name
right away.

## Your Tailscale devices

A phone or computer signed in to Tailscale as the same user as the host needs no
pairing: open the host's address and you are in. That works on
[Tailscale HTTPS](#tailscale-https) and on the host's tailnet address; a host
that is not on Linux trusts only its tailnet address. Devices tagged in
Tailscale, devices shared from another account, and every device when the host
itself is tagged still pair as below. Each device appears in
**Settings → Sharing & access** like a paired one. To require pairing for
everyone, turn off **Trust my Tailscale devices** there.

Once a device is in, it also joins every machine the host is
[linked to](./fleet.md), so one address brings in your whole fleet.

## Pair a device

In **Settings → Sharing & access**, choose **Pair device** and scan the QR code
on your phone. **Custom link** picks a label and narrower permissions. From a
terminal on the host, `iglo.code pair` does the same.

Scan the QR code on your phone, or paste the pairing URL into a browser that can
reach the host or into **Add environment** in another iglo.code web app.
Connection settings are under **Settings → Environments**. A loopback address
such as `127.0.0.1` reaches only the device opening the link.

Pairing authorizes that device for future connections. Use a fresh one-time link
for each new device; you do not need the original token to reconnect. A device
stays signed in while you keep using it, until you revoke it in **Settings →
Sharing & access** on the host. One unused for 30 days, or paired with a host
older than this release, has to pair again. Links
created in Settings can only be copied from the client that created them while
its Sharing & access page stays open. If you leave or reload that page, create
another link to share.

Browsers block plain HTTP addresses from HTTPS pages and only install the web
app over HTTPS or on `localhost`, so prefer [Tailscale HTTPS](#tailscale-https)
when you need either.

### Reach one machine several ways

A machine can have more than one route: LAN, Tailscale, another VPN, a public
URL, or an SSH forward. Tailscale shares its `100.64.0.0/10` address range with
other VPNs such as Cloudflare WARP, so an address in that range shows as VPN
unless the machine confirms it is on Tailscale. To add a route, choose **Add
route** in the machine's route list. A pairing link for a saved machine is
refused when it comes from an address that machine does not have yet; add that
address with **Add route** instead. Pairing again over an address the machine
already has still works. A new route is placed by speed, in that order, and you
can reorder routes at any time.

While connected through a paired address, iglo.code also learns the machine's
current LAN and Tailscale addresses and adds them as routes. When the machine's
LAN address changes, for example after it joins another Wi-Fi network, the
learned route follows it. The machine must allow network access for its LAN
address to be learned: the
[local network](./background-service.md#local-network-access) choice in
`iglo.code up`. You can reorder a learned route, but not remove it; it goes away
with the route it was learned through, or when the machine stops reporting that
address.

iglo.code connects over the first route that answers. Away from home, a LAN
address that does not answer is checked briefly and skipped. It is only tried
again, after the other routes, if none of them connect. While connected over a
later route, iglo.code checks the earlier ones when your network changes, when you
return to the app, and every minute, and moves back as soon as one works. A
route whose machine refused this device's sign-in is marked **Sign-in
refused**; pair that address again with **Add route** to use it.

Select the route count under the machine's name in
**Settings → Environments** to see its routes. Drag a route to change the order,
or remove it.

Open **Permissions** next to **Routes** to see what your current connection can
do on that environment. For a remote environment, this is in its route details.
Permissions shown there apply only to the route marked **In use**; other routes
are not checked.

### Balance new threads across machines

Auto balance is off by default. Enable it in
**Settings → Environments → Load balancing** to automatically choose a machine for
new threads in projects grouped across connected environments. The section
appears once two or more machines are switched on.
Each machine starts at **Normal**. Choose **Prefer** to favor it when it has CPU and
memory available, **Less often** to reduce its share, or **Manual only** to exclude
it from automatic selection. These are preferences, not fixed traffic percentages.
Preferences are saved separately in each client.

The composer checks eligible machines when choosing a draft's environment, then keeps
that choice stable. Choose **Auto balance** again to check current resources, or choose
a specific machine to override it. Choosing a branch or worktree also keeps the draft
on that machine. Existing threads stay where they started. If resource checks are
unavailable or all eligible machines are full, choose a machine manually to continue.

### Machines that are often offline

iglo.code learns which machines stay online. A machine that is online less than 22 hours
on most days, such as a laptop, counts as often offline after two days of use. While another
machine is connected or connecting, the app loads without waiting for it and does not report
it as failing to connect. Load balancing picks it only when no other machine can take the
thread, also while it is online. There is no setting.

### Choose a project's default machine

To always start a project's new threads on one machine, open the project's
settings and pick it under **Default machine**. It overrides auto balance for
that project, and you can still switch machines in the composer before sending.
If that machine is offline or has no checkout of the project, new threads start
as if no default were set. Like load balancing, the choice is saved separately in
each client.

### Tailscale HTTPS

Join both devices to the same tailnet.

Your tailnet needs MagicDNS and HTTPS certificates enabled; see
[Tailscale's HTTPS setup](https://tailscale.com/docs/how-to/set-up-https-certificates).
On Linux, iglo.code also needs permission to manage Tailscale; see
[operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)
for non-root users. If any of these is missing, iglo.code still starts but can't
add the HTTPS route.

To start a server with Tailscale HTTPS:

```bash
iglo.code serve --tailscale-serve
```

For an already-running server:

```bash
iglo.code pair --tailscale
```

The pairing link uses an address such as `https://machine.tailnet.ts.net/`.
The mapping created by `pair --tailscale` persists across restarts. Remove its
default-port mapping with:

```bash
tailscale serve --https=443 --set-path=/ off
```

If that port is already in use, choose another with
`--tailscale-serve-port`. See `iglo.code pair --help` for other pairing options.

### SSH

When you can reach the host only over SSH, forward its port to your device:

```bash
ssh -L 4773:localhost:4773 your-server
```

Use the port the server reports if it is not 4773. Run `iglo.code pair` on the
host, then open its pairing link on your device with the address replaced by
`localhost:4773`. The forward must stay open while you work. The server sees
the connection as coming from its own machine, so it works without network
access turned on.

## Browser on a remote environment

Browser tabs belong to the environment, so you and your agents see the same
tabs from any device. The web client streams them from the host. Agents keep using them while no device is
connected, and `localhost` addresses reach servers on the host.

Turn off **Settings → Sharing & access → Preview tunnel** on the host to stop
other devices from loading its `localhost` pages themselves; open tunnels
close. Tabs keep working by streaming from the host, so anyone who can use the
host's browser tabs can still view its `localhost` pages there. An
administrator can also turn it off with a
[managed policy](./managed-policy.md#other-capabilities).

[Set up Ardia](#browser-host-setup) on the host. A browser tab in iglo.code
opens its own normal Ardia window. The web client streams that page over your
existing connection. On a desktop you can also use the window in Ardia.

**Agents use your signed-in profile**, including scheduled runs with no client
connected. Windows share cookies and site storage. Take control in the pane to
type or click, then release control to let the agent continue. Read-only
connections can watch. Close an agent tab to close its page and keep the login.

On a desktop, closing the last automated tab may leave an empty Ardia window.
This protects tabs you open there while an agent is working.

The stream shows page content. Native browser menus, permission sheets, file
pickers, downloads and new popup windows stay on the host. Audio is not streamed.
On a headless host use a sign-in flow that stays in the page.

On a phone, tap the floating preview's corner dot to show its controls, then
**Pop into separate window** to keep watching in picture-in-picture over other
apps.

### Local servers

The browser lists ports held by processes your terminals and agents started.
iglo.code reads which process holds each port and never connects to it, so a
listed port opens as `http://localhost:<port>` and might not be a web page. For
an HTTPS server or a specific path, set the **Preview URL** on the project
script that starts it; iglo.code checks that address and opens it as written.

To stop listing ports, set `IGLO_CODE_PORT_DISCOVERY=0` in the environment that
starts the iglo.code server, such as
[`service.env`](./background-service.md#configure-the-service-environment) for
the background service, and restart it. Script preview URLs still appear.

### Browser host setup

On desktop Linux and macOS, iglo.code keeps using the same Ardia CLI across updates. If that version disappears or is too old, run `iglo.code browser setup` to select a replacement, then restart the iglo.code service. Ardia will ask once to allow control for the new CLI.

On **desktop Linux x86-64**, install Ardia and open it as your usual user.
Enable **Settings → Plugins → Command Line** and run `iglo.code browser setup`.
Keep Ardia running and allow control if prompted. The server uses your desktop
profiles even when started over SSH or as a service on a host with a local
graphical session. If the plugin lacks a recent CLI, setup installs a verified
copy under the server home. It leaves the system browser command alone.

On **headless Linux x86-64**, run the following once and after CLI upgrades.
Linux setup supports apt-get, pacman and dnf. On Arch and Fedora, install
Ardia at `/usr/bin/ardia` first. Use the same command on a Linux desktop
if setup requests administrator privileges for missing dependencies.

```sh
sudo iglo.code browser setup
```

On headless hosts setup installs the verified CLI, Xvfb, Mesa (for WebGL), fonts and ffmpeg.
On Debian and Ubuntu it also installs Ardia if needed. Run the server as your regular user. Without a display the server
starts Xvfb and Ardia on first use and approves the pinned CLI automatically.
The default server uses your normal Ardia profile. On a new install with group-writable
`~/.local` or `~/.local/share`, the server keeps its main Ardia profile under
`~/.ia/` instead. Custom server homes also keep their persistent profiles there.
Sign in once through the Browser pane.
Keep the home directory private. Ardia refuses control if other users can write to it.

On an Apple Silicon Mac, run `iglo.code browser setup` with Homebrew available.
On the Mac enable **Settings → Plugins → Command Line** in Ardia and keep
Ardia running under the server's account. Run setup again after enabling the
plugin. If the Mac plugin ships an older command, setup installs a verified
CLI under the server home without changing your shell command.
Allow the CLI if Ardia asks. The server uses your native Ardia profiles.
Windows and Linux ARM hosts cannot run this integration yet.

## Connect an outside agent

Claude Code, Codex, ChatGPT and other agents iglo.code did not start can drive
threads on an environment through its MCP server. See
[outside agents](./outside-agents.md) for setup.

## Link another environment

Link two machines, such as your laptop and a VPS, and agents on one can work on
the other: launch, message, wait on and stop its threads, answer their
questions, and manage its queues, projects and scheduled tasks.

Update both machines first: older versions refuse links unless **Settings → Labs →
Linked environments** is on there, or `"linkedEnvironmentsEnabled": true` is in
`settings.json` in its `userdata` directory.

On the machine you will work from, open **Settings → Environments → Linked environments**,
choose **Link**, and pick the other machine or enter its address. The list
holds the machines this app knows. If this
app is connected to that machine with a session that manages access there, it
makes the pairing code itself; otherwise paste one from that machine's
**Settings → Sharing & access**. From a terminal, use
`iglo.code environment link <address> --pairing-code <code>`. Every link has full
access: linked machines are both yours, so there is no access level to pick.

Your devices follow the links. A browser or phone is paired with one machine,
and it connects by itself to every machine that one is linked to, and to the
machines those are linked to, so their projects and threads show up there
without pairing again. **Forget** takes them
away from your devices too. A machine you paired with by hand stays when a link
goes, and a linked machine you remove from a device stays removed until it is
linked again, along with the machines your device reached only through it. The device must be able to reach the other machine's address
(its Tailscale name does); when it cannot, it tries again later.

Every link goes both ways: the other machine also links back to this one, also
at full access, using a pairing code this machine mints and delivers to it over
the link's own sign-in. There is no one-way option.

To link many machines at once, choose **Link several…** (it appears once this
app has two other machines saved). Tick the machines and confirm once. A machine can be ticked when this app is
connected to it with a session that manages access there and has an address
another machine can reach; the list says why when it cannot. Each machine
reports its own result, and the ones that failed stay ticked so you can try
only those again. Machines already linked are left as they are.

For machines no app is connected to, put one `<address> <pairing-code>` per
line in a file (make each code with `iglo.code pair` on that machine) and run
`iglo.code environment link --from <file>`, or `--from -` to read
standard input. It prints a result per line, keeps machines already linked
(checking each, so both sides learn the other's current addresses), and exits non-zero if any line failed, so the same file can be run
again with fresh codes for the failures.

The link back needs an address on this machine the other one can reach and
send credentials to: its Tailscale name, either its Tailscale HTTPS address
(`iglo.code pair --tailscale` publishes one) or its `*.ts.net` name when the
server listens on your network (`iglo.code up`). If it has none — say both
machines sit on a plain LAN with no Tailscale — the link still works this
direction, and you are told the other machine could not link back.
The other machine's version must also know how; update it and link again.
A machine that could not link back keeps the link it has, and **Link back…**
(see the map below) completes it.

You can also ask an agent to link a machine by name, such as "delegate this to
my vps". It shows a card in the thread where you pick the machine the same way,
then approve; the link goes both ways like any other. An address the agent gives
that this app does not know for one of your machines also needs a pasted code.
Paste one only for an address you trust: the code is sent there.

- A link has full access, in both directions. An agent also
  never gets more there than its own mode here, and a managed policy that holds
  a machine below full access still caps what agents may start on it.
- Threads a link starts are marked **From** and this machine's name there.
- A link works there like that machine's own agents. A link made by an older
  version may be below full access; it stays as it was, and its agents can
  change only threads it started, not that machine's own threads, projects or
  settings, and they skip its project setup scripts. Link again to make it full
  access.
- The link shows up in that machine's **Settings → Sharing & access** like any
  outside agent, and can be revoked there. **Forget** here removes the link on
  both machines and ends both sides' sessions when the other machine answers;
  if it does not answer, or runs a version without two-way links, whatever it
  holds stays until you remove it there.
- A link stays valid while both machines run iglo.code: each checks in over
  its links once a day, even when no agent uses them. One that cannot reach the
  other machine for 30 days expires, as does one to a machine on an older
  iglo.code after 30 days; link again with a new pairing code to renew one. On
  a both-ways link, renewing from either machine renews both directions.
- Each machine also checks its links every few minutes, and sooner after one
  fails, so a link marked **Failing** clears by itself once the other machine
  answers again, and a revoked one shows as soon as it is. **Check now** on a
  link, or `iglo.code environment check`, checks at once. Checking also trades
  each machine's current addresses, so a Tailscale HTTPS address that was not
  ready when you linked (a renamed machine waits for its certificate) is
  picked up later. Once a link has an https address, it drops the plain-http
  ones and uses https only.
- A browser on an https address can reach a linked machine only at an https
  address of it. When a link has only plain-http addresses, its details say so,
  and that machine's projects do not show in that browser.

On web and desktop, **Settings → Environments** opens as a map of your machines:
this app, each environment with one line per route (the one in use is
highlighted), and the machines an environment links to. Select a machine to
manage it, or switch to **List** for the same controls as rows. To link from
the map, drag the plus on an environment onto another machine, or press it and
pick one. If this app is connected to both machines, knows an address the first
can reach the other at, and its session on the other one manages access there,
it needs no pairing code.

A machine this app is not connected to, shown only because another environment
links to it, can still be linked without a code when that link has full access:
drop the plus on it and the environment holding the link gets the pairing code
from it. Your session on that environment must manage access there and hold full
access. The result is a separate link, listed and revocable on the linked
machine like any other. Links still do not chain.

Two machines linked to each other are drawn as one line with an arrowhead at each
end; they are still two links, and each is forgotten on its own. Only a link
made by an older version, or one whose link back failed, goes one way; select it
and use **Link back…** to complete it. That is offered when this app is
connected to both machines and may manage access on each. The map names a
link's access only when it is below full access.

To link one environment to several machines at once, Shift-click the machines
(or Shift-drag a box around them, or press Space on a focused machine), then
drag the environment's plus onto any of them, or use **Link several…** above
the map. Dropping the plus on a stack offers the stack's machines. The dialog
ticks the machines it can link without a pairing code and says why for the
rest. When this app is connected to none of them, each needs a pairing code,
so the map says so and offers to link one at a time instead.

Large setups fold: machines known only through links that share the same
linking environments and access levels become one stack, and once this app
knows more than 12 environments, the ones that are not connected and have no
links fold by state. Select a stack to list and filter every machine in it.
Opening a stack on the map draws its first 24 below its card: the rest of the
map stays where it is and the map grows taller, so pan or press the fit button
to see all of it. **Find a machine** above the map searches by name, and Enter
goes to the first match. The **?** button above the map lists these gestures.

The map draws the links of the machines this app is connected to; a machine it
is not connected to may hold links the map cannot show. A link reaches one
machine and does not carry on through that machine's own links.

An agent can also hand a task to a linked machine with `delegate_task`: it runs
there as an ordinary thread, in the project with the same repository (or the
one `target.projectId` names), and this thread wakes with its result when it
ends, as for any delegated task. It keeps following the task across restarts.
If the other machine revokes the link, or the link is removed here, the task
fails with that reason.

### Read a linked machine's threads

You can read a thread on a linked machine without connecting this app to it. Open
a task that was delegated there from the thread's agents, or a thread link that
points there, and the thread opens read-only, streamed through the machine you
are connected to over its link. It follows the thread live. On web and desktop
it opens as a tab in the right panel, beside the thread you are in, or in the
main view with ⌘/Ctrl-click, like
[subagents and side chats](thread-sidebar.md#open-a-thread-beside-the-one-you-are-in).
On mobile it opens in the inspector on layouts that have one, where Maximize
fills the screen, and as its own screen elsewhere. It shows the same timeline as
any other thread on web and desktop, and a shorter read-only list on mobile.

- The view is marked **Read-only** with both machines' names. To reply, approve
  or stop the thread, choose **Connect to interact**. When the link has full
  access, this app pairs with that machine in one step and opens the thread
  there; you need permission to manage access on the machine you are connected
  to. Otherwise the add-environment form opens for that machine and asks for a
  pairing code you create on it.
- This app connects to that machine directly, so it must be able to reach one of
  the addresses the link uses. If it cannot, the view says so and stays
  read-only. The new connection appears in that machine's **Settings → Sharing &
  access**, named after this device and the machine it came through, and is
  revoked there like any other.
- Files, images and published visuals stay on that machine and do not load
  here. A command's output shows as of when you open its row.
- If this app is already connected to that machine, the thread opens there as
  usual instead.
- You need permission to read threads on the machine you are connected to, and
  Linked environments must be on there. Both machines need a version of iglo.code
  that has this view.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Click the machine name next to the model picker (or press the **Composer: Host** shortcut) and pick another machine: the thread moves right away, with no confirmation. **Continue on another machine** in the thread menu and the command palette does the same. The thread has to be idle. On a new thread, the same chip picks the machine the thread starts on.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update iglo.code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update iglo.code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `iglo.code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Links are full access, but one an older version made can have less. Over such a link, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

On the host, **Settings → Sharing & access** lets authorized administrators create
pairing links and revoke client sessions. Revoking an unused link prevents new
pairings; revoke a device's session to remove its existing access. Command-line
management is available through `iglo.code auth --help`.

When the app connects to more than one environment, choose one at the top of the
page.

A session with an open connection stays listed after its access credential
expires.

To choose a token's permissions, pass `--scope` once for each scope you want:

```sh
iglo.code pair --scope orchestration:read --scope terminal:read
```

The selected scopes replace the default permissions. The same option works with
`iglo.code auth pairing create` and `iglo.code auth session issue`; each command's
`--help` lists the available scopes. Without `--scope`, pairing tokens and issued
bearer sessions get the standard client permissions, including managing access.
A terminal or a full-access agent on the host can reach those as well, so a
client that should not manage access also needs to go without `terminal:operate`
and `orchestration:operate`.

To change an existing client's permissions, create a fresh pairing link with the
scopes it needs. In a browser opened directly on the environment, open that link
to replace the browser's current grant. For a saved remote environment in the web client, use **Add Environment** with the fresh link or code; pairing
the same environment replaces its saved grant. Reconnecting alone does not change
permissions.

Grouping checkouts does not combine their permissions. Shared project settings
require `orchestration:operate` on every member environment; actions on one
checkout use that checkout's permissions.

`source-control:write` covers direct Git and pull request changes made from the
client: pushing, switching or creating branches, cloning, and removing
worktrees. It does not restrict what a task does. Starting a task in a new
worktree still creates that branch and worktree with `orchestration:operate`,
and the agent it runs can use Git however the environment allows. A project
that [lays out its worktrees with its own command](multi-repo-projects.md#lay-the-folder-out-yourself)
runs that command on the host, so creating a worktree there from the client also
needs `orchestration:operate` or `terminal:operate`; without one of them,
removing a worktree skips the project's `remove` command. The command also has
to be [approved](multi-repo-projects.md#approve-the-commands) first, from a
client with `terminal:operate`.

Settings changes, provider management, environment maintenance, and access
management can each be granted separately. New
pairings without `--scope` include the standard client permissions. Existing clients keep the
permissions they paired with and can stay connected after an update, but newly
separated features may require pairing again with the permissions they need.
Older clients may show controls that the server denies. Create a fresh pairing
link to change a client's permissions.

`filesystem:read` allows browsing host files, opening workspace files, and viewing
local changes. Add `filesystem:write` to allow editing files or saving plans to
the workspace. These scopes control direct file access from the client.

Some permissions also give a client indirect access. With `terminal:operate`,
a client can run commands that read or change any files the server’s OS account
can access, even when the pairing link omits file permissions. Grant this
permission only to clients you trust with that capability.

Treat pairing URLs and authorization codes as passwords. Do not include them in
screenshots, logs, or bug reports.
