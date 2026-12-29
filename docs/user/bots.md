# Bots

Bots appear alongside threads in their projects. Bots without a matching project appear above the folders. Select **Bots** on the rail to filter the sidebar without leaving your current page. The badge counts open cards across active bots. Choose a bot to open its dashboard, or choose **All Bots** to see the shared inbox.

Bots share their inbox through Fleet. [Set up workerd and enroll your server with fleet.json](../../infra/fleet-settings/README.md) before creating one.

## Create a bot and send work

Choose **Bots** on the rail, then **All Bots** (or **Open Bots** for your first bot). Choose **New bot**. Give the bot a name and a short slug using lowercase letters, digits and hyphens. Use the brief to describe its job. You can set a project repository, default environment and memory path. To override the primary worker or routing model, enter its provider instance ID and model together.

On the dashboard, type a request and press Enter. The router can continue an existing thread or start a new one. Turn on **New thread** to start fresh for this request. The confirmation links to the chosen thread.

## Answer cards

Blockers come first, followed by decisions, questions, replies and completed work. **Open thread** shows the conversation behind a card.

- Select an option, or several when checkboxes appear. Choose **+ Comment** beside any option or point to respond to it. Escape collapses the input and keeps your comment. You can also add a general note.
- **Explain**, **Describe**, **Recommend** and **Visualize** add context inside the card without waking the thread.
- **Send** or Command+Enter (Ctrl+Enter on Windows and Linux) sends the whole card response, including collapsed comments. **Stage** holds it in the bottom tray. Review answers there, edit or remove one, send it separately, or send the batch. Send staged answers before leaving the dashboard.
- **Reply** is an answer, explanation or proposal. **Done** means a separate check accepted the reported outcome for your request. If that check is unavailable, you’ll see **Reply**. On either card, **Ack** closes the card silently. Send a comment or type a follow-up to continue.

Workers can close a topic only after a **Done** card for the latest request, once background work finishes and no other kind of card remains open or set aside for later.

Use the card menu to put a card aside for **Later** or **Dismiss** it. Expand **Later** or **Dismissed** and choose **Move back to Open** to bring it back.

## Manage bots

Use the dashboard gear to edit or archive a bot. To restore it, expand **Archived** in **All Bots**, choose its name and select **Unarchive**.

Older bot threads remain in their projects as ordinary threads. Open one to read its history.
