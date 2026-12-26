# Private Linux desktops

Open a thread on the Linux environment that has your app, or delegate the test
to a thread there. In **Full access** with plan mode off, ask the agent to start
a private desktop with `thread_desktop` and test the app there. A child thread
can start its own desktop. Web previews still use Ardia.

The host needs Sway, XWayland, `setpriv` and systemd user scopes. Install the
input and capture commands your test uses, such as `wtype`, `xdotool` or `grim`.
The desktop has its own display and temporary home directory. Commands still
run as the server user with access to that user's files.

## Watch or take over

Ask the agent to wait for you during the test. While the run is active, open
**Private desktop** in the thread header. Sharing requires permission to
manage access, operate terminals and read threads. The host needs TailRemote
with Wayland support, `curl` and Tailscale Serve with HTTPS.

Choose **Share via Tailscale** and open the verified link. Anyone your
Tailscale rules allow to reach the host on HTTPS port 17443 can see the
desktop and send input. Share only if you trust those people. One desktop
per host can share at a time. An existing shared X11 display stays separate.

**Stop sharing** disconnects the viewer and keeps the app running. Leaving
the thread that started sharing also stops the viewer. **Close desktop**
ends the test apps and discards the temporary home. The desktop closes
automatically when the run ends or is cancelled.
