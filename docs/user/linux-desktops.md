# Private Linux desktops

Open a thread on the Linux environment that has your app, or delegate the test
to a thread there. In **Full access** with plan mode off, ask the agent to start
a private desktop with `thread_desktop` and test the app there. A child thread
can start its own desktop. Web previews still use Ardia.

The host needs systemd user scopes, Sway with `swaymsg`, XWayland, `setpriv`,
`grim`, `wtype` and `xdotool`. Each desktop has its own display and temporary
home directory. Commands still run as the server user with access to that
user's files.

## Watch or take over

Ask the agent to wait for you during the test. In the thread's **Linux**
Preview tab, choose **Take control** and click the app to type. Input requires
permission to operate both Preview and terminals. Choose **Release control**
to let the agent continue. Disconnecting the viewer also returns control.

Closing the tab ends the apps and discards the temporary home. The desktop
also closes when the run ends, is cancelled or loses its agent session.
If the server stops unexpectedly, it cleans up temporary homes it can identify
as its own on the next start. Ask the agent to start a new desktop.

Preview uses your existing connection to the environment. TailRemote remains
separate for host-level sharing. Starting a desktop leaves existing shared
displays and Tailscale routes alone.
