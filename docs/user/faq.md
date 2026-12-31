# FAQ

## What is iglo.code?

A personal fork of [T3 Code](https://t3.codes). It keeps only the server and the web client that the server hosts; there is no native app, hosted web app or tunnel service. It uses its own command, home directory and port, so it can run next to the original.

It is not a harness. Agents such as Claude Code and Codex give the model its tools; iglo.code gives those agents one interface and does not work without one.

## What do I pay for?

iglo.code is free and open source (MIT). Use your existing Claude Code subscription or another [provider account](./install.md#providers). You still pay your provider as usual.

## Why is my Claude 5-hour limit draining so fast?

iglo.code drives Claude through Anthropic's Agent SDK, which drains 5-hour limits faster than using Claude Code directly. Weekly limits are not affected. This is a known issue on Anthropic's side.

## How do I use it from another device or my phone?

Run `iglo.code up` on the machine with your code to publish it on your Tailscale network. Then open its address in the other device's browser and pair with a link from `iglo.code pair`. The host does the work and must stay awake. See [Remote access](./remote-access.md) and [Install the web app](./install.md#install-the-web-app).

## Can I add a bunch of accounts for one provider?

Add separate work and personal accounts for [Codex](./providers-codex.md#use-multiple-accounts) or [Claude](./providers-claude.md#multiple-accounts-and-presets). For a bigger pool use a self-hosted proxy such as CLIProxyAPI. iglo.code can [show pooled limits](./usage.md#connect-a-cliproxyapi-hub) but won't rotate accounts for you. Check your provider's terms.

## Can I use local models or an API key?

See [Claude routers](./providers-claude.md#openrouter-and-local-routers) and [text generation](./text-generation.md) for titles and summaries. Chat requires a configured agent.

## Where does my code go?

Your host runs the agent, which sends context to its provider. iglo.code sends no product usage events unless you configure [your own endpoint](./telemetry.md).

## Which systems are supported?

The server runs on macOS (Apple silicon and Intel, macOS 13 or newer) and Linux (x64 and arm64). Windows is not supported. Any device with a modern browser can connect.

## Why is my provider missing?

Check the CLI and sign-in on the machine that runs the server, not the device you browse from. Set its [Command](./install.md#providers) if the server uses a different `PATH`, which version managers often cause.

## Open source licenses

Open **Settings → About → Legal → Open source licenses → View licenses** to search the notices for third-party software, including device tools installed on demand. The [MIT license](https://github.com/iglo-tech/iglo.code/blob/main/LICENSE) covers source code. T3 Code's trademarks are [not included](https://github.com/iglo-tech/iglo.code/blob/main/TRADEMARK.md).
