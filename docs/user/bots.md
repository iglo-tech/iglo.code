# Bots

Bots appear alongside threads in their projects. Bots without a matching project appear above the folders. Select **Bots** on the rail to filter the sidebar without leaving your current page. The badge counts open cards across active bots. Choose a bot to open its dashboard, or choose **All Bots** to see the shared inbox.

Bots share their inbox through Fleet. [Set up workerd and enroll your server with fleet.json](../../infra/fleet-settings/README.md) before creating one.

## Create a bot and send work

Choose **Bots** on the rail, then **All Bots** (or **Open Bots** for your first bot). Choose **New bot**. Describe its job in the brief. If you leave the name blank, the bot gets a name from your first message. You can pick a project, machine and models and set a memory path.

Use a project-relative path for notes in the project. For shared notes in another repository, enter the full path to the folder under `.agent`. Each machine that runs the bot needs read access to that folder.

On the dashboard, type a request and press Enter. If you're replying to a card, choose **New task** first. The bot can continue existing work or start a new thread. Turn on **New thread** to start fresh for this request. If the router model fails, the bot shows the reason and keeps your message in the composer, so you can retry or turn on **New thread** to skip routing.

Bots and the work they start use Default mode. You can still ask for a written plan. Updating the server switches older bot conversations to Default without restarting their work, changing approval settings or moving cards out of Later. If you attach a schedule to an existing conversation, that conversation keeps its own mode.

When a bot splits a request into independent tasks in the same project, each task has its own topic. You can follow active work under the bot in the sidebar. Only cards explicitly posted by a worker appear on the dashboard; plain assistant replies, progress updates, and internal coordination stay in the worker thread. Internal helpers stay grouped with the task they support.

## Answer cards

Blockers come first, followed by decisions, questions, replies and completed work. Choose a card in the sidebar or use **@ Topic** on the dashboard. The **Replying to** line shows which task will receive your message.

Bots should explain each change and its trade-offs in plain language so you can decide without opening GitHub. This applies to every title, message, option, point and reply. If a bot posts a card with a pull request or issue number, the server asks it to rewrite the card before it reaches your inbox.

- Select an option, or several when checkboxes appear. Choose **+ Comment** beside any option or point to respond to it. Escape collapses the input and keeps your comment. You can also add a general note.
- **Explain**, **Describe**, **Recommend** and **Visualize** add context inside the card without waking the thread.
- **Send** or Enter sends the whole card response, including collapsed comments, to the task that posted it.
- **Reply** is an answer, explanation or proposal. **Done** means a separate check accepted the reported outcome for your request. If that check is unavailable, you’ll see **Reply**. On either card, **Ack** closes the card silently. Send a comment or type a follow-up to continue.

Workers can close a topic only after a **Done** card for the latest request, once background work finishes and no other kind of card remains open or set aside for later.

Choose **Snooze** in the card menu and pick a time, **Indefinitely** or **Custom…**. The card appears alongside threads in **Snoozed** in the sidebar. Open its menu to change the time or **Unsnooze** it early. Cards previously marked **Later** stay there until you bring them back.

Choose **Dismiss** to remove a card from the inbox. To restore it, open **Dismissed**, select the card and choose **Move back to Open**.

## When work stops

If a model stops responding, iglo.code stops that turn and tries once more on the same model. This happens in every thread, with or without a bot. A running command, a subagent or a question waiting for you never counts as stopped.

If the second try fails too, the bot posts one **Blocker** card that says what stands still and since when. Choose **Retry** to continue on the same model, or **Choose another model**. iglo.code never switches models for you. Dismiss the card to end the work as it is, which also settles its thread.

At a usage limit, the card says when the work resumes by itself. Another card appears if a linked machine that runs a bot's work stays unreachable for an hour. Cards close themselves when the work moves on.

## Manage bots

Use the dashboard gear to edit or archive a bot. To restore it, expand **Archived** in **All Bots**, choose its name and select **Unarchive**.

Older bot threads remain in their projects as ordinary threads. Open one to read its history.
