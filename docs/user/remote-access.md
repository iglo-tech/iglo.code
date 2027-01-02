# Remote access

Use iglo.code from a phone or another computer while it runs on a different machine. Other devices reach it over Tailscale. The server listens only on its own machine, never on your local network or a public address.

## Set up access

On the host, [install and sign in to an agent](./install.md#providers), keep the computer awake and run:

```sh
iglo.code up
```

It installs the [background service](./background-service.md) and asks whether to publish the server on your tailnet with Tailscale Serve. `--tailscale` and `--no-tailscale` answer that question, and `--yes` keeps the current settings. **Without a terminal, a needed restart runs without asking and stops running agent turns.** Check the result with `iglo.code status` (`--json` for scripts). For a server in a terminal, run `iglo.code serve --tailscale-serve` instead.

The server is then reachable at an address such as `https://machine.tailnet.ts.net/`. On the same machine use `http://127.0.0.1:4773`. Rename a host in **Settings → Environments** or run `iglo.code environment name "Big Box"`.

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)). `iglo.code up --tailscale` and `iglo.code pair` set up Tailscale Serve on port 443 if needed. Use `--tailscale-serve-port` with `serve` if 443 is taken. Remove the mapping with `tailscale serve --https=443 --set-path=/ off`.

## Your Tailscale devices

On a Linux host, a device signed in to Tailscale as the same user as the host needs no pairing: open the Tailscale HTTPS address and you are in. Tagged devices, devices shared from another account, and every device when the host itself is tagged still pair. On a Mac host every device pairs.

To require pairing for everyone, turn off **Settings → Sharing & access → Trust my Tailscale devices**. Once a device is in, it also joins every machine the host is [linked to](./fleet.md).

## Pair a device

**A pairing code is all that keeps other tailnet devices out. Keep links and codes private.**

1. In **Settings → Sharing & access**, choose **Pair device**, or run `iglo.code pair` on the host. `iglo.code pair --no-tailscale` prints a link for a browser on the same machine.
2. Scan the QR code on your phone or open the link in a browser that can reach the host. To add the host to another iglo.code web app, paste the link into **Settings → Environments → Connect**.
3. After 30 days of inactivity, pair again. For a lost link, [revoke it and any unknown sessions](#manage-or-revoke-access) before making another.

### Install it as an app

On a phone or tablet, iglo.code offers to install itself when the browser supports it over HTTPS. On iPhone and iPad it shows the **Add to Home Screen** steps instead. If you chose **Not now**, or to install it on a computer, use **Settings → About → Install app**. The row is missing when the app is already installed or the browser can't install it from the page.

### Reach one machine several ways

A machine can have more than one HTTPS route, such as its Tailscale name and a public URL. Select the route count under its name in **Settings → Environments** to see, reorder or **Add route**. iglo.code learns a paired machine's Tailscale address by itself. Saved plain-HTTP and SSH routes from older versions are dropped. **Permissions** next to **Routes** shows what your connection can do.

### Balance new threads across machines

With 2+ connected machines, enable **Settings → Environments → Load balancing** to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**. Your primary server saves this across browsers.

### Choose a project's default machine

To always start a project's threads on one machine, pick it under **Default machine** in the project's settings. It overrides load balancing. If that machine is offline or has no checkout, new threads start as if no default were set. You can still switch in the composer.

## Browser on a remote environment

The web client streams browser tabs from the host over your connection, including `localhost` pages. Page content only: native menus, permission sheets, file pickers and downloads stay on the host, and audio is not streamed. Choose **Take control** to type or click. Read-only connections can watch.

Turn off **Settings → Sharing & access → Preview tunnel** on the host to stop other devices from loading its `localhost` pages themselves. Streamed tabs still work.

### Browser host setup

Tabs run in [Ardia](./browser.md) with your signed-in profile. **Agents use that profile too**, including in scheduled runs with no client connected. Close an agent tab to close its page and keep the login.

- **Desktop Linux x86-64**: install Ardia, open it as your usual user, enable **Settings → Plugins → Command Line** and run `iglo.code browser setup`. Keep Ardia running and allow control if prompted.
- **Headless Linux x86-64**: run `sudo iglo.code browser setup` once and after CLI upgrades (apt-get, pacman and dnf). On Arch and Fedora install Ardia at `/usr/bin/ardia` first. Setup adds Xvfb, Mesa, fonts and ffmpeg, and Ardia itself on Debian and Ubuntu. Run the server as your regular user, then sign in to sites through the Browser pane.
- **Apple Silicon Mac**: run `iglo.code browser setup` with Homebrew available. It turns on Ardia's **Command Line** control and restarts Ardia once. Keep Ardia running under the server's account.

If setup needs a newer CLI, it installs a verified copy under the server home and leaves your own command alone. If that version later disappears or is too old, run setup again and restart the service. Keep your home directory private: Ardia refuses control if other users can write to it. With a group-writable `~/.local`, or a custom server home, profiles live under `~/.ia/`. Linux ARM hosts can't run this integration yet.

## Link another environment

Link two machines and agents on one can work on the other. **Every link has full access in both directions, so link only machines you trust.** A thread still can't exceed its own [permissions](./permission-modes.md), and a [managed policy](./managed-policy.md) still applies.

1. Update both machines.
2. On the machine you will work from, open **Settings → Environments → Connect**.
3. Tick the machines, or paste a link from **Pair device** in the other machine's **Settings → Sharing & access**.

You can also ask an agent to link a machine and approve its card, or use a terminal:

```sh
iglo.code environment link <address> --pairing-code <code>
iglo.code environment link --from <file>   # one "<address> <pairing-code>" per line, - for stdin
iglo.code environment check
```

- **Your devices follow the links.** A browser paired with one machine connects by itself to every machine in the chain that it can reach. Agents' access does not chain. **Forget** removes the link on both machines and takes the machine away from your devices, unless you paired it by hand.
- The link back needs a Tailscale HTTPS address on this machine. If it fails, the link works in one direction until you fix the address and choose **Connect** on it.
- Links renew daily while both machines run iglo.code. One that can't reach the other machine for 30 days expires. **Failing** clears by itself when the machine answers. **Check now** checks at once.
- A browser on an HTTPS address can reach a linked machine only at an HTTPS address. A link's details say when it has none.
- A link from an older version can be below full access. Its agents change only threads they started and skip project setup scripts. Link again to upgrade it.

**Settings → Environments** opens as a map. Drag a machine's plus onto another machine to link them, or Shift-click several first. **List** shows the same machines as rows, and **?** lists the gestures.

### Read a linked machine's threads

Open a remote thread link to follow it read-only. Choose **Connect to interact** for files or actions.

### Continue a thread on another machine

Update both machines. Finish or stop subagents. On an idle thread click the machine name next to the model picker, or choose **Continue on another machine** from the menu, and pick the destination. **The thread moves right away with no confirmation.** You can also ask the agent to move it and approve its card. A missing project is added automatically over a full-access link.

The original becomes read-only. Recent messages travel with the thread. Recreate scheduled tasks on the destination.

- **Git** needs a commit. A new worktree receives unpushed commits, edits and new files. Ignored files stay behind. Push first for transfers over 50 MB. An already checked-out branch gives you a detached checkout. A divergent destination branch can block the move.
- Commit and push submodule edits and changed Git LFS content first. Commit parent gitlink changes or avoid **Skip** on the destination. Stage LFS renames, copies and deletions. LFS files arrive as pointers and need Git LFS and a trusted endpoint. LFS inside submodules can't move.
- **No project** allows 10,000 entries and 50 MiB. Ignored files, `.env` variants and `node_modules` stay behind. Links, nested repositories, special files and incompatible names can block transfer.
- Subagent threads stay behind. If one resumes after a usage limit, its result goes to the moved thread. When that machine is off, iglo.code keeps trying for about a week and then says so in the copy left behind. Check the report for leftover work and `iglo.code/moved/…` branches. If limited by an older link, open the destination and choose **Make it a normal thread** to lift those restrictions.

## Manage or revoke access

In **Settings → Sharing & access** filter to the intended host first. Changes can affect every displayed environment. Revoke unused links and each session for a lost device. **Sign out all other clients** also ends unused pairing links and incoming machine links.

**A revoked device on your own tailnet can sign back in while Trust my Tailscale devices is on.** Remove a lost device from your tailnet too.

Use `iglo.code pair --scope orchestration:read` to limit access. Repeat `--scope` for additional permissions. To change a saved environment's permissions, pair a fresh link with **Add route** in its route list.
