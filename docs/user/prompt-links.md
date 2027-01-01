# Prompt links

A prompt link opens iglo.code with a prompt ready to send. Use one to share a prompt on social
media, or to put a one-click fix in a pull request comment.

A link never runs anything. It opens a draft. You read the prompt, then press Send. A link cannot
change your permission mode, branch, or worktree. Your own defaults apply.

## Make a link

Open the command palette and choose **Copy prompt link**. It copies the draft in the composer.
In a project on a recognized source control host, **Copy prompt link with repo and model** also
adds the repository and the model you picked. Sent messages have a **Copy prompt link** button too.

You can also write a link by hand, using the address you open the web app at:

```
https://<web-app-address>/new?prompt=Rate%20my%20swearing
https://<web-app-address>/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://<web-app-address>/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Meaning                                                                       |
| ---------- | ----------------------------------------------------------------------------- |
| `prompt`   | The prompt. Required, except on pull request links. At most 8,000 characters. |
| `repo`     | A repository, as `owner/name` on GitHub or its URL.                           |
| `provider` | A provider such as `codex` or `claude`.                                       |
| `model`    | A model of that provider, by its id or name.                                  |
| `pr`       | A pull request, as `owner/name/123` on GitHub or its URL.                     |

Encode the prompt for a URL. In JavaScript, use `encodeURIComponent`.

## Open a link

- **No `repo`**: the draft opens without a project, on the machine you used last.
- **`repo`**: the draft opens in your most recently used project for that repository. A fork
  counts only for its own owner. When you do not have the repository, choose **Clone** or **Use
  without project**.
- **`provider` and `model`**: used when you have that provider set up. Otherwise your default
  model is used, and iglo.code tells you.
- **`pr`**: opens the thread linked to that pull request on any connected machine, with the prompt
  in its composer. When no thread is linked, the draft goes on the pull request branch in a new
  worktree. iglo.code checks the code out only after you confirm, because the checkout runs your
  setup script on it.

`repo` and `pr` URLs work on any source control host iglo.code supports, such as GitLab or Bitbucket
Cloud. A self-hosted server at an address like `git.example.com` works once you have a project from
it and that project's machine is [signed in to the server](./source-control.md). Links to other hosts
are refused, and a repository off GitHub is always shown with its host.

A thread link with a prompt, such as `https://<web-app-address>/<environment>/<thread>?prompt=…`,
puts the prompt in that thread's composer. If you already typed a draft there, iglo.code asks
before it replaces it.

iglo.code removes characters you cannot see, such as zero-width and hidden tag characters, because
they can hide instructions for the agent. When a prompt had them, iglo.code warns you that it may be
malicious.

## Share a thread

**Copy thread** copies a link to the thread. Paste it anywhere, such as Slack, a GitHub comment,
or your notes. Only someone connected to the machine that runs the thread can see it. In iglo.code,
a thread link in a message opens the thread in the app.
