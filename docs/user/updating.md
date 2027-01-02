# Updating iglo.code

iglo.code installs from [GitHub Releases](https://github.com/iglo-tech/iglo.code/releases). Each machine follows a channel: **stable** (the default) or **nightly**. Update a [source checkout](./install.md#run-from-source) with `git pull` and a rebuild.

## Update a machine

```sh
iglo.code update
```

Pass a version, such as `iglo.code update 1.2.3`, to pin one. The command asks before restarting a background service. Pass `--yes` to skip the question, or decline and run `iglo.code service restart` later. Stop and start a server you run by hand yourself. If a release has no archive for the machine, the update fails and changes nothing.

On a machine that is always on, the background service downloads updates in advance. It installs them only when you choose to.

## Switch between stable and nightly

Run `iglo.code update --channel nightly`. The machine keeps following that channel. To return to an older stable release use `iglo.code update --channel stable --allow-downgrade`. A switch is blocked if the database has schema changes the target doesn't support yet.

## Update from the web app

Hover over **Update** in the sidebar to preview the outdated providers and servers it covers. Use **Settings → Environments** for a single server or **Settings → Providers → Update** for one agent. The confirmation counts the running threads that restarts will interrupt. Running chats keep their CLI until the session ends.

- **Update when idle** waits until agents on all listed machines stop. Keep the tab open.
- **Update server** works remotely for background services and rolls back if it fails.
- **Copy update command** appears for a server started by hand. Stop it, run the command there and start it again with your usual options.
- **Settings → Providers → Advanced → Automatically update provider CLIs** installs provider releases a day old when no agent is working. It needs provider update checks, which also download new model catalogs.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once iglo.code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed. A settled captain is, because it keeps working.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.

## Troubleshooting

For a version mismatch, update the side named in the notice and reload the web app. After a failed update, retry once and check that you updated the server's machine, not only the device you are using. Only one server can use an iglo.code home at a time.

### Update refused: old service launcher

If the error gives an `iglo.code service restart` command, run it on the host including any `--base-dir`, wait for reconnect and retry the app update. Otherwise the running launcher could damage the database if a long upgrade rolls back, so update once by hand.

**Manual updates make no automatic database backup.** Work from a terminal outside iglo.code. Stopping the service closes integrated terminals.

1. Identify the home with `iglo.code service status`. It is `~/.iglo.code` unless you set `IGLO_CODE_HOME` or `--base-dir`. Substitute that path throughout.
2. Stop the service without uninstalling it. Wait for both launcher and server to exit.
   - If you run the launcher in a terminal yourself, press `Ctrl-C` there.
   - Linux: `systemctl --user stop iglo.code` then check `systemctl --user status iglo.code` for inactive.
   - macOS: `launchctl bootout gui/$(id -u)/code.iglo.service` then wait until `launchctl print gui/$(id -u)/code.iglo.service` reports no service.
3. Copy the database and any `-wal` and `-shm` files to a **new directory**. Verify all copies before proceeding.

   ```sh
   mkdir -m 700 ~/iglo-code-backup && cp ~/.iglo.code/userdata/statev2.sqlite* ~/iglo-code-backup/
   ```

4. Run `iglo.code update --yes --base-dir ~/.iglo.code`. Add `--channel nightly` for Nightly. The upgrade has no time limit, and finished steps are kept if it is interrupted. Follow database progress in `userdata/logs/boot-service.log`, or `~/Library/Logs/iglo.code/boot-service.log` on macOS.
5. Check `iglo.code service status --base-dir ~/.iglo.code`. If stopped, disabled or missing, run `iglo.code service install --base-dir ~/.iglo.code`.

## Recover V1 threads

First launch copies `state.sqlite` to `statev2.sqlite`. The V1 database is left unchanged and later changes don't sync. Messages and settings carry over. Live sessions, checkpoints, tool activity and approval history don't. Repeat key constraints on the next turn.

iglo.code does not have a whole-thread export command. Before a major server update, stop the server and back up your `userdata` directory (`~/.iglo.code/userdata` by default, or `<base-dir>/userdata`).

If a migrated transcript is missing, inspect your backup read-only without pointing a server at it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

```sql
-- List legacy threads
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;

-- Print one transcript
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```
