# Built-in browser

iglo.code includes a built-in preview browser beside your conversation so you and your agents can inspect local dev servers, annotate UI issues, record flows, and test web apps without leaving the thread.

## Open and navigate

- Open the right panel in a thread and choose **Browser** (or click a running dev server in the thread's **Servers** list).
- **Where tabs run** — [Set up Ardia on the host](./remote-access.md#browser-host-setup). The pane shows the same page the agent controls.
- **Passkeys and browser sign-in prompts**: The built-in browser can't use passkeys, security keys, browser account pickers (FedCM), or digital ID wallets. Sign-in pages that ask for one fall back to their other methods, such as **Try another way** on Google.
- **Find on page**: Press `mod+f` inside a browser tab (or use its **⋮** menu if the page intercepts `mod+f`).

## Profiles, viewports, and settings

Configure defaults in **Settings → Browser**:

- **Browser profiles** — Default uses Ardia’s main profile. To use another Ardia profile, add its exact name and choose **Set as default**. A new name creates a profile on first use. Removing the entry clears cookies and cache. Delete the profile itself in Ardia.
- **Viewport, zoom & appearance**: Set **Default browser viewport** (fill, freeform, or phone/tablet presets with portrait/landscape rotation), **Default browser zoom**, and **Default browser appearance** (system/light/dark).
- **Links & search**: Configure **Open links in** and **Search engine**.

## Import previous browser data

On a headless Linux server, run `sudo iglo.code browser setup` again after updating. Use an up-to-date web client with a standard pairing to that server. A restricted connection needs environment maintenance, access management and browser control permissions. In **Settings → Browser**, choose your old profile as the default. Select one host in the settings scope. Next to **Import logins from the previous browser**, check the destination profile and select **Import…**. This starts the managed browser if needed. If a connection check fails, reconnect and choose **Retry**.

Choose **Chromium**, check **Import into** if shown, and review the selected categories. On the standard six-category form, iglo.code selects only **Cookies** and **Passwords**. On other layouts, select them yourself and deselect any other data you don’t want. Follow Ardia’s prompts and finish the import. Only the import window is shared. The server uses a temporary copy and keeps the original. If the managed account already has a Chromium profile, setup leaves it alone and skips the import.

Open a site you used before in that profile. If you’re signed in, return to **Settings → Browser** and choose **I verified my sign-in**. This dismisses the offer for that profile on that host. Cancel to retry instead. Expired sessions and sites that use other storage may still require sign-in.

## Pick elements, annotate, and record

- **Element picker & annotations**: Pick elements or annotate regions on the page to attach them directly into the composer as inline context chips.
- **Screen recordings**: Record browser interactions directly from the tab toolbar. Configure **Browser recording frame rate**, **Show key presses in recordings**, and **Show mouse presses in recordings** in **Settings → Browser**.

## Agent browser access

**Agents share your saved logins and site data.** This includes scheduled agents
and runs started with no browser pane open. Agent sessions use separate tabs in one
window per profile. iglo.code minimizes that window where supported and keeps a single blank tab when idle. Closing a tab keeps your sign-ins. Private tabs
and disposable profiles are no longer available. Only grant browser access to
agents you trust with those accounts.

If Settings → Browser reports that Ardia control is off, open Ardia on the named host. Go to **Settings → Plugins → Command Line**, turn **Control** on, then choose **Retry** in iglo.code.

On KDE, the live view and screenshots can stall while all displays are off, for example when a laptop lid is closed. Wake a display to restore frames. Agents can still request text-only snapshots.

Agents can open tabs, navigate, click, type, inspect accessibility snapshots, and take screenshots using iglo.code's `preview_*` tools.

- Toggle **Settings → Browser → Agent browser access** (per environment or project override; takes effect when the next agent session starts). When it is off, iglo.code also stops turning on [Claude in Chrome](./providers-claude.md#claude-in-chrome) automatically. Your own Claude in Chrome settings, such as `--chrome`, still apply.
- **Floating preview**: By default, agent-opened tabs float over chat, and closing the right panel floats its browser tab (**Settings → Browser → Auto-show floating preview**). Turn this off to open agent tabs in the right panel instead and to close the panel without a float.
- **Take control**: Click **Take control** before interacting with an agent's tab, and release control when you want the agent to resume.
