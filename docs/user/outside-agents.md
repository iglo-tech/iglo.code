# Outside agents

To let another app control iglo.code, run **Use iglo.code in another app (MCP)** from the command palette. For the reverse direction see [MCP servers and skills](./tools.md).

**Access covers the environment.** A project ID selects a target without restricting access to it. Don't authorize a client that should only see one project.

Copy **MCP URL** in **Settings → Sharing & access** or run `iglo.code mcp url` on the host. OAuth needs HTTPS or localhost:

- **An agent on your own computers** can use `localhost` on the host or its [Tailscale HTTPS](./remote-access.md#tailscale-https) address. A plain `http` address can't finish signing in.
- **A hosted agent**, such as ChatGPT, must reach the environment from the internet. iglo.code does not publish one for you, so put the environment behind your own public HTTPS address first.

## CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http iglo-code https://<environment-address>/mcp
  claude mcp login iglo-code   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add iglo-code --url https://<environment-address>/mcp
  codex mcp login iglo-code    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (from a browser already allowed to manage access, which starts at **Read only**, or with a one-time pairing code from **Settings → Sharing & access** / `iglo.code auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

Call `thread_launch` with a `title`, a `message` and either `projectId` or `scratch: true`. Include a unique `clientRequestId` for recovery. Follow up with `thread_wait` or `thread_read`. Outside agents can't be woken automatically. Tools that act as a thread, such as subagents, secret requests, rendered HTML, the browser preview, devices and worktree handoff, only work inside iglo.code threads.

If a launch reply is lost, call `thread_list` in the same session and environment before retrying. Pass the original `clientRequestId` and `projectId`. For Scratch, replace `projectId` with `allProjects: true`.

## Host scripts (`iglo.code thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(iglo.code thread start . "Find why the tests are slow")
iglo.code thread send "$id" "Now fix it" --wait
iglo.code thread send "$id" "Start over: review the diff" --fresh
iglo.code thread show "$id"
iglo.code thread configure "$id" --provider codex --model gpt-5.5
iglo.code thread settle "$id"
iglo.code thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `configure <id>` alone prints the thread's provider and model. With options it changes the next turn's model. Wait for idle before switching providers.
- `thread list` shows a thread that asked a question as `needs input`. `send` answers that question. Use `--fresh` for a new session after answering. Literal `/clear` here sends text.
- Use `iglo.code thread unsettle` or send a message to reopen.
