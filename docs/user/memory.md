# Memory

Memory gives agents a project's own notes before they ask you or guess. The
notes are Markdown files in the repository, next to the code, so everyone who
clones it and every agent working in it share them. Agents search them with
`iglo.memory`, which iglo.code installs and keeps up to date for you.

## Turn it on

1. Open **Settings → Memory**. iglo.code installs `iglo.memory` on each
   environment by itself; choose **Install** if it is not there yet.
2. Add an OpenRouter key under **OpenRouter key**, or turn on **Use Cloud speech
   key** to reuse the key you saved for dictation in **Settings → Voice**.
3. Under **Projects**, turn memory on for a project. The first time, iglo.code
   adds `.agent/` to the repository and lists the files it created. Commit them.

You can also run **Memory: enable for this project** or **Memory: disable for
this project** from the command palette while a thread in that project is open.

## Where notes live

- `.agent/knowledge/` holds lasting facts, one per file.
- `.agent/decisions/` holds decisions and why they were made.
- `.agent/inbox/` is for rough drafts. It is never searched.

Agents write and edit notes like any other file. After notes change, they run
`memory_prepare`, which writes small files under `.agent/memory-vectors/`.
Commit that folder together with the notes: it is what lets search find them
for everyone without paying to index them again. Two branches that change
different notes merge without conflicts.

Memory is per repository. A project in a subfolder of a repository uses the
repository's `.agent/` folder.

## The key

Searching and preparing notes call OpenRouter. Each environment uses its own
key, and anyone who can run agents on that environment uses it. Without a key
in iglo.code, `iglo.memory` falls back to the key saved by its own
`iglo.memory init` in a terminal on that machine.

Under **Other environments**, **Set key** saves a key on another environment
this browser is connected to. The key goes straight from your browser to that
environment, never through the server that loaded the page.

## Turning it off

Turning memory off for a project hides the memory tools from agents there and
leaves the repository untouched; turn it on again at any time. **Use memory**
turns it off for every project on that environment.

**Install and update automatically** controls iglo.code's own copy. Turn it off
to stop updates, or choose **Remove** to delete that copy. To run a copy you
installed yourself, set **Custom binary path**; if that file is missing, memory
reports an error instead of using another copy.
