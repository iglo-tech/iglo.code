# Bots

A bot is a long-lived thread you write to instead of picking a thread yourself. For each message it decides what to do: handle it there, or start a thread in the project it belongs to, in any project or linked environment. When it can't tell what you want or where it belongs, it asks you in its own chat.

## Start a bot

In a new thread, turn on **Bot** in the composer bar, next to the machine and model. Your first message defines the bot: describe its role, give it a first task, or both. The switch is off on every new thread, so a thread is an ordinary one unless you turn it on. An agent can start a bot too, by passing `bot` to `iglo-code_thread_launch`.

The bot keeps that first message as its standing role. Later messages are ordinary messages; nothing suggests where they go before you send.

## Find your bots

Bots sit in the thread list with your other threads, marked with a **BOT** badge before the title. **Bots** in the project rail, below **Needs you**, lists only bots, from every project.

## See what a bot started

A bot's thread details list the threads it launched or delegated to, with each one's project and status. Click one to open it.

A bot uses the same tools as any agent: `iglo-code_thread_launch` to start an independent thread and `delegate_task` when it needs the result back. Threads it starts are ordinary threads.
