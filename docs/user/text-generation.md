# Text generation models

iglo.code writes some text for you: thread titles, commit messages, pull request titles and
descriptions, branch names, and voice transcript cleanup. Pick the model for this in
**Settings → Threads → Text generation model**. **Settings → Source control & issues** and
**Settings → Voice** can each pick a different one.

By default, a coding agent such as Codex or Claude writes this text, starting a session for each
request. A **text generator** — a model API that only writes text — is usually faster and cheaper.

## Add a text generator

Go to **Settings → Providers → Text generators** and choose **Add generator**:

- **OpenAI** or **Anthropic** — enter an API key.
- **OpenRouter** — enter an OpenRouter key to use any model it serves.
- **Custom (OpenAI-compatible)** — enter the base URL of any other endpoint, such as Ollama at
  `http://localhost:11434/v1` or LM Studio. Local endpoints usually need no key. The environment's
  server makes the requests, so on a remote environment `localhost` means that machine, not yours.

Give it a name if you add more than one from the same service. Your key is stored on the
environment, like other [secrets](./secrets.md), and can come from a secret provider instead of
being typed in.

iglo.code lists the service's models to check the connection, then shows the model picker for each
text task so you can switch any of them to the new generator, or keep what they use. **Test** next
to a picker has the chosen model answer a tiny prompt, which proves the key works; some services
list their models without checking it. **Show models** in the generator's menu lists its models
and refreshes the list after the service adds some.

Each request sends the API what the task needs, such as the staged diff for a commit message.

Turning a generator off or removing it restores the default model for each text task.

## Carry context across a rate-limit pause

Choose **Settings → Threads → Thread compaction model** to let iglo.code send conversation text
and activity to a tool-free model. The same setting applies to `/compact` on long threads. On a
rate-limit pause, choose a model on another provider instance so it can prepare the checkpoint
before the original provider becomes available. The thread resumes in a fresh session on its
original provider when the checkpoint is ready. The retry keeps its original schedule.

The picker offers compatible text generators, Claude Code, Codex with isolated threads
(CLI 0.180.0 or later), Grok Build without a custom sandbox policy, Pi models available
without extensions, and OpenCode 2's stateless endpoint. Some OpenCode plans block that endpoint.
A provider can write commit messages or clean up dictation and still have access to tools.
For example, Antigravity can run commands in some configurations. Only models that can run
without tools appear in this picker. Other providers can resume from a checkpoint prepared
by one of those models.

If the checkpoint is unavailable, still in progress at retry time, or from the paused instance, automatic retry uses
the original session. Clear the model to return to native compaction and retry. A successful
handoff shows a compaction entry in the thread. Server debug logs record preparation and fallback
reasons.

## What text generators can't do

Review guides read the checkout over many steps, so they always use a coding agent. If your source
control writer model is a text generator, review guides use Codex or Claude instead, and fail if
neither is set up. To choose which, pick one in **Settings → Source control & issues → Review guide model**.

A [managed policy](./managed-policy.md) that limits providers also turns off text generators.
