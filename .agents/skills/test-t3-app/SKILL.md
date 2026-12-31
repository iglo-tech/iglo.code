---
name: test-t3-app
description: Test iglo.code's web UI in an isolated browser with development state or browser fixtures. Use for browser verification, browser pairing recovery, and test fixtures.
---

# Test T3 web

Run browser verification autonomously. Use a private test HOME and an isolated
profile. For deterministic input, responsive layout, and regression checks, run
focused `vp test run` browser tests with the real components and test fixtures.
For a full client and server flow, use the built-in Browser panel with a test
profile and the dev server below. Choose the coverage that exercises the change.
If one route is unavailable, continue with another isolated route. Report what
you verified and any gaps. Never use a personal login as a test fixture.

## Start the app

Reuse this task's healthy dev server if it uses the checkout's isolated `.iglo.code`
home. Otherwise run `vp run dev --home-dir .iglo.code` from the repo root and keep
its terminal session. Read the actual ports and pairing URL from the output.
Never run against `~/.iglo.code/userdata` or set `VITE_HTTP_URL` or `VITE_WS_URL`.

Test with meaningful project and thread data. Read
[references/sqlite-fixtures.md](references/sqlite-fixtures.md) only when
inspecting or seeding SQLite. Stop the test server before direct fixture writes.

## Drive agent turns for free

Do not spend a paid model to see a turn render. `vp run dev` registers the
`Replay (dev)` provider, which replays recorded turns with simulated streaming
through the real adapter and orchestration. Its models are scenarios:
`showcase` covers thinking, a plan, tool calls, an approval, and markdown.
Press `Ctrl+Alt+Shift+R` for a picker (GNOME takes that key for screen
recording), call `window.t3dev.replay("showcase")`
with `preview_evaluate`, or run
`node apps/server/src/bin.ts thread start --base-dir .iglo.code --provider devReplay --model showcase <project> "go"`.
When the test needs real provider behavior, use that provider's cheapest
model, such as Haiku for Claude or Luna for Codex.

## Use the Browser panel

Call `preview_status`. If no tab can be automated, call `preview_open`, including
when status reports `available: false` or `tabId: null`. Status can report
unavailable simply because no tab exists yet; opening a tab needs no user action.
If the panel is unavailable, use isolated browser tests for the affected flow.

Use the dev server's startup URL once unless it belongs to the user. Never open
the user's link. For a separate or replacement URL, run
`node apps/server/src/bin.ts pair --base-dir .iglo.code` from the same repo root.
Omitting the base directory in a plain clone can target the live database.
Use `preview_navigate` once per link, then `preview_snapshot` and T3's interaction
tools in the same tab.

## Verify and retain

Exercise the affected flow and capture the state that proves it works. Actually
look at the rendered result and think as a user using the feature—check layout,
visual hierarchy, alignment, and end-to-end flow—and iterate on anything that
feels awkward or unfinished until you are satisfied before handing back. Keep
the server and panel available when the user requests a live preview. Otherwise
close test tabs and stop temporary servers after verification. Stop only processes you started,
using retained terminal sessions or captured PIDs.

For sharing, follow [Dev servers and test data](../../../AGENTS.md#dev-servers-and-test-data).
Keep other credentials out of screenshots, commits, and replies.
