# Built-in browser

iglo.code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Where tabs run** — [Set up Ardia on the host](./remote-access.md#browser-host-setup). The pane shows the same page the agent controls.
- **Passkeys and browser sign-in prompts**: The built-in browser can't use passkeys, security keys, browser account pickers (FedCM), or digital ID wallets. Sign-in pages that ask for one fall back to their other methods, such as **Try another way** on Google.
- **Find on page**: Press `mod+f` inside a browser tab (or use its **⋮** menu if the page intercepts `mod+f`).

## Profiles, viewports, and settings

Select the profile name beside the address bar to see whether another thread on this machine shares your logins. Reading in parallel is fine. Before switching accounts, turn on **Reserve for this thread**. If another thread already uses that profile, wait for its tabs to close or choose another existing profile under **New tab in Ardia**. Turn on **Reserve on open** before picking a profile to start with exclusive access.

A reservation blocks other iglo.code threads on this machine. It does not lock Ardia itself. Close the reserved tab and its popups to release it, or turn the reservation off in each. Restarting the server ends its preview sessions and reservations.

Configure defaults in **Settings → Browser**:

- **Browser profiles** — Default uses Ardia’s main profile. To use another Ardia profile, add its exact name and choose **Set as default**. A new name creates a profile on first use. Removing the entry clears cookies and cache. Delete the profile itself in Ardia.
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

**Agents share your saved logins and site data.** This includes scheduled agents
and runs started with no browser pane open. Agent sessions use separate tabs in one
window per profile. iglo.code minimizes that window where supported and keeps a single blank tab when idle. Closing a tab keeps your sign-ins. Private tabs
and disposable profiles are no longer available. Only grant browser access to
agents you trust with those accounts.

If Settings → Browser reports that Ardia control is off, open Ardia on the named host. Go to **Settings → Plugins → Command Line**, turn **Control** on, then choose **Retry** in iglo.code. On a Mac, `iglo.code browser setup` turns it on for you and restarts Ardia once.

On KDE, the live view and screenshots can stall while all displays are off, for example when a laptop lid is closed. Wake a display to restore frames. Agents can still request text-only snapshots.

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using iglo.code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, iglo.code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
