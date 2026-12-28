# Codex

Use your ChatGPT plan or an existing Codex CLI login to code in iglo.code.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex →
Sign in to Codex** in **Settings → Providers**. iglo.code installs the Codex CLI
with OpenAI's installer if it is missing, then signs you in. On the same computer,
OpenAI's sign-in page opens in your browser. From another device, iglo.code shows
a code to enter on OpenAI's page; the first time, turn on device code sign-in in
your ChatGPT security settings. You can also choose **Use API key** instead and paste your key.

## Connect with ChatGPT

To have iglo.code run Codex on your ChatGPT plan instead, open
**Settings → Providers → Add provider → Codex** and choose **ChatGPT account**. For a remote machine,
select that environment first. iglo.code uses the `codex` installed on that machine, and if
there is none it runs OpenAI's installer there; sign in on OpenAI and allow sharing of your
ChatGPT plan.

Manage shared usage and credits in ChatGPT through **Manage usage** in iglo.code.
If a request uses a feature that ChatGPT sharing does not support, use another
provider for that request.

Fast and Ultrafast speeds are unavailable with this connection. To use the speed
options your account supports, [use an existing Codex login](#use-an-existing-codex-login).

When reconnecting, choose the same account in iglo.code and on OpenAI's sign-in
page. Signing out stops running threads but keeps their history and lets you
reconnect later.

If remote sign-in cannot return automatically, paste the full URL from the final
localhost page into the sign-in panel, even if that page could not load.

## Use an existing Codex login

iglo.code can use your installed Codex and its existing login. Run `codex login`
on the environment's machine to sign in. [Provider setup](./install.md#providers)
covers installation and custom configuration.

Running `codex login` does not change a managed ChatGPT connection. In
**Settings > Providers**, choose **Add provider → Codex → Codex CLI**
and add it. Then select that instance from the thread's model
picker. See [Use multiple accounts](#use-multiple-accounts).

## Allow more time for provider checks

If an authenticated Codex installation reports “Timed out while checking Codex
app-server provider status,” set `IGLO_CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the
iglo.code server's environment and restart it. See [Provider check timeouts](./install.md#provider-check-timeouts)
for configuration and other providers.

## Let Codex work longer

Choose **Persistent** under **Reasoning** in the model picker to let Codex work
longer on a task. It can use up your limits faster. Choose another level to turn
it off. Only models and accounts that offer Persistent show it.

New threads and delegated tasks start at `model_reasoning_effort` from `config.toml` when the
model offers that level, and otherwise at the model's own default. A level you choose or save as
a default in iglo.code wins.

## Generate images

Codex can generate images directly in an iglo.code thread when your Codex version,
model, and account support native image generation.

If Codex reports that its image tool is unavailable, image generation may be
disabled in its configuration. In **Settings → Providers**, edit your existing
Codex provider and add this to **Launch arguments**, keeping any other arguments:

```text
-c features.image_generation=true
```

This enables the feature for that iglo.code provider without changing your shared
Codex configuration. You do not need another provider instance or a separate image
API key. The flag does not add image support to an unsupported model or account.

Launch arguments apply to Codex sessions started after you save them. Start a new
thread with the same Codex provider and ask it to generate an image. The completed
image appears in the thread.

## Use multiple accounts

Add another ChatGPT account in **Settings → Providers**, then select the account
from the thread's model picker. Compatible accounts can continue the same thread.
Connecting accounts through iglo.code leaves your CLI login unchanged.

### Multiple CLI logins

A shared config folder with a separate account folder lets work and personal accounts continue
the same threads. The accounts share Codex sessions and configuration while keeping
their own login and available models.

Keep your first account in `~/.codex`. On the environment's machine, sign the
second account into a fresh directory:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

Then add a second Codex instance in **Settings > Providers**:

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | Leave empty         |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

Both instances must use the same **Config folder**. iglo.code prepares the shared
state in the account folder; do not populate it by copying your whole Codex
home.

The second account needs its own `auth.json` file. If Codex uses an OS credential
store, configure file storage for this setup. See
[OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).

Use a completely separate **Config folder**, with no account folder, when you want
separate Codex sessions and configuration. That instance cannot continue threads
from the other home.

## Switch accounts in an existing thread

Choose the other account from the thread's model picker. iglo.code offers compatible
Codex instances that share the thread's **Config folder**. Changing accounts does
not move the conversation into a separate Codex home.

If the account is missing from the picker, compare the home paths in provider
settings. If two instances show the same unexpected account or models, check their
reported accounts, refresh provider status, and confirm the second instance has
its own shadow path and login. A shadow-home conflict usually means the directory
contains a copied Codex setup. Use a fresh shadow directory and sign in again.

## Generate audio

Type `$sound` in a Codex thread, select **Sound**, and describe the clip. Try “Make a five-second
stereo loop of rain falling on a tent.” iglo.code saves the WAV in the thread. Open it to play or
download it. The Sound plugin must be installed and enabled for the Codex account on that
environment.

## Answer questions while Codex works

Codex can ask a question and keep working. Answer it in the thread's question
panel. The answer becomes a new message: it reaches the active turn, or starts
another turn if Codex has finished. Unanswered questions survive reconnects.
If you do not want to answer, dismiss the question from its panel. Dismissing
closes it without sending anything to Codex. This requires a Codex version that
supports async questions.

## Approve app access

Codex tools can request access to another app. Respond to the named app's request
in the thread in the web app. Some tools offer access for one request,
the current session, or permanently. See [Permission modes](./permission-modes.md)
for command and file approvals.

## Sign in to an MCP server

When an MCP server you added to Codex needs you to sign in, it shows under **Needs attention**
in **Settings → Tools**, and the Settings button in the sidebar shows a dot. Choose **Sign in** next
to the server and approve access on the page it opens. Your browser then goes to a page that may not load, especially when Codex runs on another machine: copy that page's
address, paste it into iglo.code, and choose **Finish sign-in**. Codex reconnects the server and keeps the sign-in for other threads on the same Codex instance; an instance with its own
home, such as a second account, may need to sign in separately. Signing in needs permission to
manage providers.

## Use the OpenAI Chrome extension

Connecting ChatGPT in **Settings → Providers** signs in the Codex provider.
Using your signed-in Chrome profile through the extension requires a browser
connection for the current Codex thread.

If an iglo.code thread reports `The browser access host is unavailable`, its browser
host is unavailable; this does not identify an extension connection failure.
For a task that requested Chrome, follow [OpenAI's setup guide](https://learn.chatgpt.com/docs/chrome-extension),
then select Chrome in a Codex chat in ChatGPT on your computer.
If the task runs on a remote environment, `localhost` in that browser
refers to your computer. Forward the remote page's port or use a URL reachable
from your computer before repeating the task. Connecting to iglo.code through a
tunnel does not by itself expose that page. iglo.code's built-in browser
preview uses its own browser session.

## Use Daybreak

Models with cyber access programs show a Cyber Access option in the model
options. It starts on Standard, or on Daybreak when `config.toml` in your Codex
home sets `daybreak = true` or the model only runs under Daybreak. Your choice carries
over to new threads. Custom models do not offer it. If Codex rejects a turn
because your login lacks the program, switch Cyber Access back to Standard or
sign in to Codex with an account that has it.

## Codex says I hit a usage limit

When Codex stops on a usage limit, the thread names the window that ran out and
when it resets, when Codex reports them. Send the message again after the reset. On a workspace plan the
message also says whether your workspace owner needs to add credits or raise the
spend limit to continue sooner.

## Send feedback to OpenAI

In an existing Codex thread, send `/feedback` with an optional description, for
example `/feedback The agent stopped before finishing the tests`. This uploads
the conversation and Codex logs to OpenAI. The returned thread ID can be shared
with OpenAI support.

## Background compaction

**Settings → Labs → Background compaction** prepares context during a turn to shorten
pauses. Codex requires remote compaction v2. Changes take effect on the next turn.
