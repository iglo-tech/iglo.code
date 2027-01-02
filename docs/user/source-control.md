# Git, diffs and pull requests

## Connect an account

Install Git and sign in on the machine running your agents. Enable the host in **Settings → Source control & issues** and choose **Rescan**. Git clone, fetch and push need their own SSH or HTTPS credentials.

| Host            | Sign in                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub          | [`gh`](https://cli.github.com/) 2.81.0+ → `gh auth login`, a saved token or `GH_TOKEN`. For Enterprise use `--hostname` or `GH_ENTERPRISE_TOKEN` and `GH_HOST`. |
| GitLab          | [`glab auth login`](https://gitlab.com/gitlab-org/cli)                                                                                                          |
| Forgejo / Gitea | `fj --host https://your-server auth add-token` or `gt auth login --host https://your-server`. See [Forgejo and Gitea](#forgejo-and-gitea).                      |
| Bitbucket       | [Cloud token](#bitbucket-tokens) or [Data Center](#bitbucket-data-center)                                                                                       |
| Azure DevOps    | `az extension add --name azure-devops` then `az login`                                                                                                          |
| GitCafe         | Saved token, `CAFE_TOKEN` and `CAFE_HOST`, or `cafe auth login --host https://git.cafe/api`                                                                     |
| Cursor Origin   | `origin auth login` then `origin auth setup-git` if push prompts                                                                                                |
| TanStack Source | Saved token, `SRC_TOKEN` or `src auth login --web`                                                                                                              |

### Several GitHub accounts

Update all clients first. Select a `gh` account per owner in **Source control & issues → GitHub** or per repository in project **Source control**. Saved tokens and `GH_TOKEN` override these choices. Otherwise iglo.code tries repository, owner, host, then active `gh` login.

Restart agent sessions after switching and verify the account before writing. Explicit provider credentials, external OpenCode, Copilot and Enterprise Server can use different logins. See [Copilot](./providers-copilot.md).

### Forgejo and Gitea

Install [`fj`](https://codeberg.org/forgejo-contrib/forgejo-cli) or [`gt`](https://gitea.com/gitea/cli) 2.0+. `gt` replaces the archived `tea`, so sign in again if you used `tea`. iglo.code prefers a matching `fj` login and falls back to `gt`. Servers under a URL subpath always use `gt`.

With several servers use full URLs. `owner/repo` and newly published repositories go to `gt`'s default server, set with `gt config set default_host https://your-server`. Select one of several accounts with `gt auth switch <user> --host https://your-server`.

### Bitbucket tokens

In **Source control & issues → Bitbucket Cloud**, prefer a repository, project or workspace access token. Grant repository and PR read/write, pipeline read for logs or write for reruns. Publishing requires a workspace token with `repository:admin`.

For account-wide access, clear **Access token** first and use your Atlassian email and **Create an API token**. Review the preselected permissions and expiry. Server equivalents are `IGLO_CODE_BITBUCKET_ACCESS_TOKEN` or `IGLO_CODE_BITBUCKET_EMAIL` and `IGLO_CODE_BITBUCKET_API_TOKEN`.

### Bitbucket Data Center

For version 8+, save the server's web URL including any subpath and a repository-write token from **Manage account → HTTP access tokens**. Use `PROJECT/repository` or `~user/repository`. Creating repositories needs project admin access.

## Show Git actions

**Git actions** are hidden by default. Enable **Settings → Appearance → Thread details → Git actions**. Canceling a push leaves completed commits and any accepted push in place.

## Start, clone, or publish a project

Choose **Add Project** to select a host or paste a Git URL. **New project** initializes a repository in the existing folder set in **Settings → Threads → Projects folder**, or under `~/.iglo.code/projects` when that is empty. Enable **Settings → Threads → Clone into host folders** for `<host>/<owner>/<repo>` paths. For a local repo without a remote, **Git actions → Publish Repository** adds `origin` and pushes your commits.

## Review turn changes

Open **Diff** in the right panel. In the source picker choose **Latest turn** or **Turn** and a number. Select lines and leave comments, then send the collected feedback from the composer. These comments go to the agent.

- **Uncommitted** shows working changes. **Changes** compares against the base branch. **Commits** lists up to 100 recent local commits. Use the repository picker for [multi-repo projects](./multi-repo-projects.md).
- Search loaded files with `Cmd/Ctrl+F`. Change layout, colors or whitespace handling in **Settings → Diffs & pull requests**.
- Open workspace files from the diff or chat. Edits save automatically and require `filesystem:write` remotely. Outside files are read-only. If an agent changes a file while you edit it, iglo.code keeps both texts and asks which to use. Use **Open in panel** to keep a file beside chat, or change **Settings → Chat → Open file links in**.

## Create, review, and merge pull requests

Use **Git actions** to commit, push and open a PR. In **Pull requests**, draft comments stay local until submitted. **Load new commits** before submitting or merging if the branch changed.

- Enable **Settings → Source control & issues → Review guides**, then **Guide → Write guide** for a Claude, Codex or Grok Build walkthrough. Use **Rewrite guide** after pushes.
- To route PRs through another machine signed into the same account, enable **Settings → Environments → Pull request sharing** on both. Grant **Read and act** only to machines you control.

## Linked pull requests and watching

Manage PRs in **Linked items**. Ask the parent agent to watch a PR or toggle the eye in thread details. Required checks passing, failures, approval requests, reviews, comments, conflicts and merge or closure can wake the agent. Toggle off to stop watching without stopping the thread.

Watching also ends on merge, close, Stop, settlement, archive, ten consecutive comment-only wakes or eight consecutive read failures. Unsupported hosts can save links without tracking status. For a custom review URL, give the agent the full URL, repository path and numeric review ID.

## GitHub stacks

**Merge stack** includes every open layer below the selected PR. **Rebase stack** rewrites remote branches bottom-up and can restart checks. It leaves your checkout alone.

## Issues

Choose **Open issues** in the command palette and **Link to this thread** to track one. Remote writes require `source-control:write`. In **Settings → Source control & issues** connect:

- **Linear** with an API key and project teams. New issues default to the first team. Full URLs can reach other issues your account can access.
- **Jira Cloud** with site, email and [API token](https://id.atlassian.com/manage-profile/security/api-tokens), then bind projects. Service Management comments default to **Internal note**. Choose **Reply to customer** for a public reply.

## Troubleshooting

- **Background fetch or start from origin cannot authenticate, but `git fetch` works**: These fetches never prompt, so iglo.code clears `GIT_ASKPASS` for them. For a noninteractive helper, set both `GIT_ASKPASS` to the helper path and `IGLO_CODE_GIT_PRESERVE_ASKPASS=1` on the host, then restart. This preserves only Git’s helper. SSH prompts and interactive Git Credential Manager dialogs stay disabled. See [service.env](./background-service.md#configure-the-service-environment).
- **Fork PR badge missing**: Set upstream with `git branch --set-upstream-to=<remote>/<branch>`.
