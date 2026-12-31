# Running iglo.code in the background

## Manage the service

Install the `iglo.code` command first ([Command line](./install.md#command-line)), then run these commands on the host machine:

| Task                                    | Command                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------- |
| Set up access from other devices        | `iglo.code up`                                                          |
| Check how other devices reach it        | `iglo.code status`                                                      |
| Install and start (or repair)           | `iglo.code service install`                                             |
| Check status and log path               | `iglo.code service status`                                              |
| Update to a newer release               | `iglo.code update`                                                      |
| Restart                                 | `iglo.code service restart`                                             |
| Stop and remove from startup            | `iglo.code service uninstall`                                           |
| Remove service, launcher, and downloads | `iglo.code uninstall` (keeps `~/.iglo.code/userdata` and `service.env`) |

- Pairing codes are never written to logs; run `iglo.code pair` or `iglo.code up` on the host to connect a device.
- `iglo.code update` asks before restarting (pass `--yes` in scripts). Pin a version with `iglo.code update 0.0.42`, switch tracks with `--channel nightly`, or downgrade with `--allow-downgrade`. `preview` is a maintainers' test channel whose builds can be broken. See [Updating](./updating.md).

## Tailscale access

The service listens only on this machine. `iglo.code up --tailscale` sets `IGLO_CODE_TAILSCALE_SERVE=true` in `service.env`, so the service publishes itself on your tailnet when it starts and removes the route when it stops. A pairing code is all that keeps other tailnet devices out. See [Remote access](./remote-access.md).

## Configure the service environment

Add `KEY=VALUE` entries to `service.env` in the iglo.code home directory (`~/.iglo.code/service.env` by default). Values are literal (quote spaces or `#`; no shell expansion) and survive installs and updates.

```dotenv
IGLO_CODE_PORT=4773
IGLO_CODE_TAILSCALE_SERVE=true
```

- `PATH`, `IGLO_CODE_HOME`, `IGLO_CODE_BOOT_SERVICE_UNIT`, and `IGLO_CODE_SERVICE_LAUNCHER_CONTEXT` cannot be overridden here.
- Run `iglo.code service restart` after editing (and `chmod 600 ~/.iglo.code/service.env` if it holds secrets).

If an agent is missing, set **Settings → Providers → Command** to its absolute path on the host. After restarting, check `iglo.code service status` and refresh the provider.

## Keep running after logout

- Linux needs systemd user services and lingering. For memory pressure run `iglo.code service protect` as your user, review the changes before granting sudo, then restart the service. Reverse with `iglo.code service protect --undo`.
- On macOS stay logged in and lock the screen. If protected folders fail, grant Full Disk Access to the `iglo.code` path in `~/Library/LaunchAgents/code.iglo.service.plist`. That path stays the same across updates.

The sidebar warns when a host is short on memory or disk, or overloaded. On Linux it names the agents using the most, and you can force stop one there.

## Keep macOS permissions across updates

The release signature can change with each build, which can reset macOS permissions. With a Developer ID Application certificate, iglo.code can sign each update locally. Only enable this for releases you trust. The key stays on your Mac.

1. Run `security find-identity -v -p codesigning` and set `IGLO_CODE_SERVICE_SIGN_IDENTITY` in `service.env` to the certificate's 40-character fingerprint.
2. Run `iglo.code service install` once with the updated CLI.
3. Run `iglo.code service permissions` while signed in to the Mac. Approve the prompts for Accessibility, Screen & System Audio Recording and Full Disk Access. `--only accessibility`, `--only screen` or `--only files` opens one pane.
4. Run `iglo.code service permissions --cleanup` to list old paths. Remove old versions under `runtime/versions` yourself and keep the launcher and any browser apps. The command never changes grants.

If signing fails over SSH, unlock the login keychain and run the printed install command in Terminal on the Mac.

## Troubleshooting

Run `iglo.code service status` on the host to see the log path and health checks:

| Status                                 | Fix                                                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linger-disabled`                      | Run `sudo loginctl enable-linger "$(id -un)"` (or `ssh -t your-server '...'`), then retry setup as your normal user. Never run iglo.code as root. |
| `linger-unavailable`                   | Check `loginctl show-user "$(id -un)" --property=Linger` and verify `systemd-logind`.                                                             |
| `user-manager-unavailable`             | Run `systemctl --user status` in a login session to verify systemd user support.                                                                  |
| `service-disabled` / `service-stopped` | Check the log and `systemctl --user status iglo.code.service`, then run `iglo.code service install`.                                              |
| `restart-pending`                      | Run `iglo.code service restart` to switch to the newly installed version.                                                                         |

## Reclaim database space

**Settings → Labs → Delete old tool calls** permanently removes older tool details and reasoning above 1 GiB, including inactive subagent output after two days and ordinary thread output after 30. Compaction can shorten older calls after two days. Messages remain. Turn this off on each host to stop deletion. Lost details stay lost and long outputs can still be truncated.

Space returns gradually. **Settings → Maintenance → Reclaim** appears when at least 1 GiB can be returned. It forces compaction and **stops running agents**. Older databases need this once before they shrink automatically.

For manually started servers (or CLI use), stop any hand-started server and run:

```sh
iglo.code doctor          # Interactive repair (auto-stops/restarts a background service)
iglo.code doctor --dry-run
iglo.code doctor --fix    # Non-interactive recommended repairs
```

- Needs free disk space of ~2× active data size (in `TMPDIR`/`/var/tmp` and beside the database). Large databases can take over an hour.
- `iglo.code doctor` optionally offers to remove the legacy pre-0.1.0 `state.sqlite` backup only when all active projects and threads exist in the current database (`--fix` never deletes it automatically).
