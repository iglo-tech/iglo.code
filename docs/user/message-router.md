# Route messages to agent roles

The router lets you write every request in one place. You type the message, and iglo.code picks the agent role and the topic (a thread bound to that role) that should get it. It needs [agent roles](./agent-roles.md): the router only sends to role-bound threads.

Open it with **Route a message** at the bottom of the sidebar, from the command palette, or with `mod+alt+g`. While the box is empty, it lists your open topics grouped by role.

## How a message is routed

1. **Explicit signals come first.** A message that quotes a line from one topic (`> …`) goes to that topic without asking a model, unless that topic belongs to a different role than the thread you opened the router from; then you choose. Writing in a thread's own composer is never routed.
2. **Otherwise a small model classifies it.** It sees the role list and each role's description, plus up to six recent open topics per role (title and the last couple of messages). It answers with a role, an existing topic or "new topic", and a confidence. It uses the [text generation model](./text-generation.md) set in **Settings → Threads → Text generation model**.
3. **Below the confidence threshold, you choose.** The router shows the top candidates and "New topic in <project>" with their confidence. Set the threshold in **Settings → Threads → Agent roles → Router confidence** (70% by default).
4. **It never switches role on its own.** If you open the router from a role-bound thread and the model picks a different role, you choose. Opened from anywhere else, a confident pick is sent at once, and the result shows which role and topic got it so you can move it in one click.

Topic titles, recent messages, and your message reach the model as data it is told not to follow, but a crafted title can still sway a pick. That is why a pick is never sent to another role than the one you are working with.

When the model is unavailable or its provider can't run plain text prompts, the router ranks topics by the words they share with your message and always asks you to choose.

A new topic starts in the role's project. If the role covers several projects, each one is a separate choice. A confident pick is sent at once. The result shows **role → topic** and the confidence, with **Open topic** and **Wrong topic? Move…**.

## Move a message

**Move…** under one of your messages in a role-bound thread sends it to another topic you pick. It arrives there as a new message. The original stays with a **Moved to …** link, and the copy gets a **Moved from …** link back. Only the text moves. The source thread's context is not copied, and attachments stay where they were. A message moves once, and its link stays: moving the copy back adds a second link rather than removing the first. Another device shows new links the next time it opens the thread.

## Measure it

Agents and MCP clients read routing statistics with `iglo-code_router` (`action: "stats"`, optional `since` and `until` ISO times):

- `threadsCreated.manual` counts role-bound threads you started by hand in the window, without the router (`manualThreadIds` lists up to 20). The goal is 0. Threads without a role, such as ordinary coding threads, are not counted. `threadsCreated.router` counts threads the router created.
- `classifierMoveRate` is how many of the classifier-routed messages you later moved, divided by all classifier-routed messages. The goal is 5% or less (`0.05`). `routed` splits the routed messages into explicit, classifier, and your own choice.

`action: "moves"` lists a thread's moves. Agents cannot route through the router, since routing spends model calls; they send with the usual thread tools.

Thread counts come from the thread list itself: router-created threads have ids starting with `thread:router:`. How each message was routed (method and confidence, as the dialog reported them) and the moves are kept in `fork-router-ledger.jsonl` in the server's state folder. It is appended without syncing to disk, is read into memory once, and grows without limit. It is not part of the thread database, so back it up separately if the numbers matter to you; losing it loses the routing history and the moved links, not any messages.
