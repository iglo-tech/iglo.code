# Built-in browser

Open **Browser** in the right panel or select a dev server in **Servers**. Pages run in [Ardia on the host](./remote-access.md#browser-host-setup), and the pane shows the same page the agent controls. Use the toolbar to pick an element, annotate a region for your prompt or record a flow. Set viewport, recording options, default profile and link handling in **Settings → Browser**.

Press `mod+f` to search the page, or use the tab's **⋮** menu if the page intercepts it.

## Sign-in pages

- The built-in browser can't use passkeys, security keys, browser account pickers (FedCM) or digital ID wallets. Choose another method on the page, such as **Try another way** on Google.
- When a sign-in opens another window, choose **View popup** on the original tab. If an agent opened it, choose **Take control** to finish signing in. You can return to the original tab without reloading it.
- The preview reports popups that could not open and permissions, such as the microphone, that were not granted. It can miss a request made before it connected.

## Browser profiles

**Default** uses Ardia's main profile. To use another one, add its exact name under **Settings → Browser → Browser profiles** and choose **Set as default**. A new name creates a profile on first use. Removing the entry clears its cookies and cache. Delete the profile itself in Ardia.

## Agent browser access

**Agents share your saved logins and site data**, including in scheduled runs with no browser pane open. Only grant access to agents you trust with those accounts.

**Settings → Browser → Agent browser access** applies to the next agent session for the environment or project. Turning it off leaves explicit [Claude in Chrome](./providers-claude.md#claude-in-chrome) settings intact. Choose **Take control** before interacting with an agent's tab, then release it to resume.

Agent sessions use separate tabs in one window per profile, minimized where supported. Closing a tab keeps your sign-ins. Private tabs and disposable profiles are not available.

## Troubleshooting

- **Ardia control is off**: open Ardia on the named host, go to **Settings → Plugins → Command Line**, turn **Control** on and choose **Retry** in iglo.code. On a Mac, `iglo.code browser setup` turns it on and restarts Ardia once.
- **Frozen live view on KDE**: the view and screenshots can stall while all displays are off, for example with a closed laptop lid. Wake a display. Agents can still request text-only snapshots.
