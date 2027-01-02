# Text generation models

iglo.code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. An enabled generator that fails a request returns an error. Turning it off or removing it restores the default model for each text task, which can be a cloud model. Check the default and any source control or voice overrides before sending private text.

## Carry context across a rate-limit pause

Choose **Settings → Threads → Thread compaction model** to let iglo.code send conversation text, activity and task references to a tool-free model. It prepares a checkpoint while a usage-limited turn waits, and summarizes long threads for manual and automatic compaction. While a thread's prompt cache is still warm and its provider has quota left, the thread's own model compacts it instead, because reading the cache is cheaper and keeps the full context. iglo.code estimates how long the cache lasts for providers that don't report it. If that compaction hits the usage limit, the selected model takes over. Pick a model on another provider instance so it can run during the pause. The retry keeps its schedule and resumes in a fresh session on the original provider.

- The picker offers compatible text generators, Claude Code, Codex with isolated threads (CLI 0.180.0+), Grok Build without a custom sandbox policy, Pi models that work without extensions, and OpenCode 2's stateless endpoint, which some plans block.
- If the checkpoint is missing, unfinished or can't fit active delegated tasks, the retry uses the original session. If the prompt cache will still be valid, iglo.code skips the summary.
- Clear the model to return to native compaction and retry.

## Limitations

- **Review guides** always require a coding agent (Codex, Claude or Grok Build), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
