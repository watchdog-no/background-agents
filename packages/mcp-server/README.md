# @open-inspect/mcp-server

> **Deprecated.** The control plane now serves the same tools at `https://<control-plane>/mcp`,
> which a client reaches with nothing to build or install, signing in with OAuth:
>
> ```bash
> claude mcp add --transport http open-inspect https://<your-control-plane>/mcp
> ```
>
> or with a token, by adding `--header "Authorization: Bearer oi_pat_..."`.
>
> This package will be removed once the hosted server covers everything it does. The tools and the
> control-plane client live in `packages/control-plane/src/mcp-tools/`; this package only registers
> them over stdio.

MCP server over the Open-Inspect control plane. It runs locally over stdio, so an MCP client such as
Claude Code or an IDE can inspect sessions and their child sessions, start, steer, stop, archive,
and rename them, read automation runs, create and run automations, and manage skills without the web
UI.

## Security model

Requests authenticate with a **personal access token** you issue to yourself in the web UI
(**Settings › Access tokens**). The control plane decides what each request may do. This server only
presents tools:

- **The token acts as you, within its grant.** Every request is attributed to you, and to the token
  that made it. The token's permissions are the overlap of the permissions you granted it and your
  role's permissions now, so it never exceeds either. If your role loses a permission, or your
  account is suspended, the token loses it too.
- **It reaches only routes that accept tokens.** Each route the tools call declares that it accepts
  personal access tokens. Every other route refuses one, whatever it was granted. A token cannot
  create, list, or revoke tokens, so a leaked one cannot issue itself a successor.
- **You can revoke it immediately** under Settings › Access tokens. No deploy is involved.
- **Your workspace's API policy also applies.** An administrator can turn tokens off, cap their
  lifetime, limit the permissions they may hold, or revoke any member's token, and each change
  applies to existing tokens at once.

The control plane stores only a SHA-256 hash of the token. The token itself sits in plaintext in
your MCP client's configuration, like any local API key, so grant it only what you will use, and
give it the shortest lifetime that works.

### Choose the grant for what you want the assistant to do

| You want the assistant to…               | Grant                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Investigate sessions and automation runs | `sessions.read`, `automations.read`, `skills.read`                                                                            |
| Also read cost and reliability analytics | add `analytics.read`                                                                                                          |
| Also hand work off to sessions and steer | add `sessions.create`, `sessions.collaborate` (which needs `sessions.read`), and `repositories.use` and/or `environments.use` |
| Also stop, archive, and rename sessions  | add `sessions.lifecycle` (which needs `sessions.read`)                                                                        |
| Also run existing automations            | add `automations.trigger.own` (or `.any`), `sessions.create`, and the targets' use permission                                 |
| Also create automations                  | add `automations.create`, `sessions.create`, and `repositories.use` and/or `environments.use`                                 |
| Also import and update skills            | add `skills.manage` (the picker adds `skills.read` with it)                                                                   |

The **Read-only** button in the token picker selects the first row and every other read permission
your role has and your workspace allows.

### Prompt injection

The read tools return content that the agent, tools, and repositories in a session produced, and
that content goes straight into your assistant's context. Treat it as untrusted. Text in a session
transcript or diff can ask the assistant to call a write tool. A write tool used that way acts with
your authority:

- A session started or prompted this way runs those instructions in a sandbox, as you, straight
  away. It has your repository and environment access, and the secrets sessions receive, and it can
  push branches and open pull requests.
- An automation runs its instructions later, in a sandbox, as you. It has your repository and
  environment access, and the secrets those sessions receive.
- A skill with a `global` assignment loads into every later session in the workspace, not just
  yours.

Three things limit this:

- A token without write permissions cannot be talked into writing. The control plane refuses the
  call whatever the assistant sends. This is the only one of the three that is enforced.
- Every write tool is annotated `readOnlyHint: false`. That is a hint, not an enforced prompt:
  whether your client asks before running the tool depends on its settings, and a client set to
  approve tools automatically will not ask. Check yours before you grant write permissions, and read
  what a write is about to create before you approve it.
- Sessions, automations, and skills created this way are visible in the dashboard and audit log. You
  can stop or archive a session, and delete an automation or skill, there.

A token with `sessions.lifecycle` can also be talked into stopping a session, which loses the prompt
it was working on, or archiving or renaming one, which you can undo. These tools reach every session
you can manage, not only your own: a teammate's session you could stop or archive in the web UI, the
token can too. A workspace owner can see every member's private sessions, so a workspace owner's
token with `sessions.lifecycle` can stop, archive, unarchive, or rename those as well, audited to
the token and as break-glass access. An administrator's token cannot reach them. Workspace owners
who do not want this should issue assistant tokens without `sessions.lifecycle`.

For investigation, a read-only token is the right default.

## Setup

1. Issue a token in the web UI under **Settings › Access tokens › New token**. Name it after the
   machine it lives on, choose its permissions and lifetime, and copy the value. It is shown once.
2. Build the server:

   ```bash
   npm run build -w @open-inspect/shared
   npm run build -w @open-inspect/mcp-server
   ```

3. Register it with your MCP client, from the repository root:

   ```bash
   claude mcp add open-inspect \
     --env OPEN_INSPECT_CONTROL_PLANE_URL=https://<your-control-plane> \
     --env OPEN_INSPECT_TOKEN=oi_pat_... \
     -- node /absolute/path/to/packages/mcp-server/dist/index.js
   ```

| Variable                         | Purpose                                                                 |
| -------------------------------- | ----------------------------------------------------------------------- |
| `OPEN_INSPECT_CONTROL_PLANE_URL` | Control plane worker URL (`https://`)                                   |
| `OPEN_INSPECT_TOKEN`             | Personal access token (`oi_pat_…`)                                      |
| `OPEN_INSPECT_WEB_APP_URL`       | Optional. Web app URL, which session links in tool results are built on |

The first two are required. Without `OPEN_INSPECT_WEB_APP_URL`, tool results carry no session `url`.
The process exits with a message on stderr if either is missing, or if the token is not shaped like
a personal access token. The URL must be `https://`, because the token travels in an `Authorization`
header on every request. Plain `http://` is accepted only for a loopback host (`localhost`,
`127.0.0.1`, `[::1]`). Redirects are refused rather than followed, so a redirect cannot send the
token anywhere else.

When a tool fails, its output says why:

- A `401` means the token was mistyped, revoked, or expired, or that your workspace has turned
  tokens off or capped their lifetime below the token's age. Issue a new one, if tokens are on, and
  update the client configuration.
- A `403` with `permission_required` names the permission the token was not granted, that your role
  no longer has, or that your workspace's token policy no longer allows. A `403` with
  `missing_permission` does not say which permission is missing, so the error names every permission
  the tool needs.

`claude mcp add` does not check that `--env` values are non-empty. If you fill them from a command,
check that the command printed something.

## Tools

Each tool's description states the grant it needs, so the assistant can tell you what is missing.

| Tool                          | Route                                              | Grant                                                       |
| ----------------------------- | -------------------------------------------------- | ----------------------------------------------------------- |
| `list_sessions`               | `GET /sessions`                                    | `sessions.read`                                             |
| `get_session`                 | `GET /sessions/:id`                                | `sessions.read`                                             |
| `get_session_events`          | `GET /sessions/:id/events`                         | `sessions.read`                                             |
| `get_session_messages`        | `GET /sessions/:id/messages`                       | `sessions.read`                                             |
| `get_session_diff`            | `GET /sessions/:id/diff`                           | `sessions.read`                                             |
| `get_session_diff_file`       | `GET /sessions/:id/diff/:revisionId/files/:fileId` | `sessions.read`                                             |
| `list_session_targets`        | `GET /me/teams`, `/repos`, `/environments`         | `sessions.create`, `repositories.read`, `environments.read` |
| `list_models`                 | `GET /model-preferences`                           | `sessions.create`                                           |
| `create_session`              | `POST /sessions`, then its first prompt            | `sessions.create`, `sessions.read`, `sessions.collaborate`  |
| `send_prompt`                 | `POST /sessions/:id/prompt`                        | `sessions.read`, `sessions.collaborate`                     |
| `stop_session`                | `POST /sessions/:id/stop`                          | `sessions.read`, `sessions.lifecycle`                       |
| `archive_session`             | `POST /sessions/:id/archive`                       | `sessions.read`, `sessions.lifecycle`                       |
| `unarchive_session`           | `POST /sessions/:id/unarchive`                     | `sessions.read`, `sessions.lifecycle`                       |
| `rename_session`              | `PATCH /sessions/:id/title`                        | `sessions.read`, `sessions.lifecycle`                       |
| `list_session_children`       | `GET /sessions/:id/children`                       | `sessions.read`                                             |
| `get_session_child`           | `GET /sessions/:id/children/:childId`              | `sessions.read`                                             |
| `list_automations`            | `GET /automations`                                 | `automations.read`                                          |
| `list_automation_invocations` | `GET /automations/:id/invocations`                 | `automations.read`                                          |
| `get_automation_run`          | `GET /automations/:id/runs/:runId`                 | `automations.read`                                          |
| `create_automation`           | `POST /automations`                                | `automations.create`, `sessions.create`                     |
| `trigger_automation`          | `POST /automations/:id/trigger`                    | `automations.trigger.own` or `.any`, `sessions.create`      |
| `list_skills`                 | `GET /skills`                                      | `skills.read`                                               |
| `import_skill_from_git`       | `POST /skills/import` (+ preview)                  | `skills.read`, `skills.manage`                              |
| `update_skill_from_git`       | `POST /skills/:id/reimport` (+ …)                  | `skills.read`, `skills.manage`                              |
| `get_cost_analytics`          | `GET /analytics/dashboard`                         | `analytics.read`                                            |
| `get_reliability_analytics`   | `GET /analytics/dashboard`                         | `analytics.read`                                            |

`create_session`, `create_automation`, and `trigger_automation` also need `repositories.use` or
`environments.use` for their targets, the same checks you face in the web UI. A triggered run uses
only what the token was granted, even where your role allows more.

`get_session_diff` lists a diff's changed files without their patches; `get_session_diff_file` reads
one file's patch, using the revision and file ids from that list. `list_automation_invocations`
returns one invocation per firing, each with its child runs (one per target); `get_automation_run`
reads one child run by its id.

`get_session_events`, `get_session_messages`, `list_automations`, and `list_skills` are paged. Pass
the cursor from a response back to continue. `list_automations` also filters by name (`search`) and
by target repository (`repo_owner`, `repo_name`, either alone).

`get_cost_analytics` and `get_reliability_analytics` report from the web dashboard's Analytics Cost
and Reliability tabs: spend per day and by source with a monthly run rate, and turn error rate per
day and by source with the top failure reasons and latest failed turns. Both take `days` (7, 14, 30,
or 90) and `scope` (`human`, `agent`, `automation`, or `all`), defaulting as the dashboard does, and
count only sessions the token's owner can see.

### Session writes

The session tools hand work off from your machine to a cloud session: push a branch, start a session
from it, and steer it while it runs.

- `list_session_targets` lists where a session can start, as the web UI's new-session picker does:
  each of your teams with the repositories and environments its sessions can use, and, unless the
  workspace requires a team, what a session without a team can use. A team granted every repository
  is listed as `"all"`, meaning `allRepositories`. It takes an optional `team_id`, a `search` term,
  and a `limit` per list (50 by default, at most 200), reports how many matched, and keeps the whole
  answer small enough for a client to hold. `list_models` lists the enabled models a `harness` can
  run, with their reasoning efforts. Both need `sessions.create`: a token reads your teams and the
  model list only to choose where a new session goes. An OAuth connection asked to step up for
  either is asked for everything starting a session takes, so one sign-in covers both.
- `create_session` takes the first prompt and a target: one repository (`repo_owner`, `repo_name`,
  and an optional `branch` to start from) or one `environment_id`. It also takes an optional
  `team_id`, `visibility`, `title`, `harness`, `model`, and `reasoning_effort`. It creates the
  session, then sends the prompt. If the prompt is refused, the error names the session that was
  created, so the assistant sends the prompt with `send_prompt` rather than starting another. If the
  prompt times out or the connection drops, it may already be queued, so the error says to read the
  session with `get_session` before sending it again.
- `send_prompt` queues a follow-up prompt behind whatever the session is processing. It works only
  on sessions you may collaborate on.
- Session tools (`create_session`, `list_sessions`, `get_session`, `list_session_children`,
  `get_session_child`) include a `url` linking to the session in the web UI: top level on
  `create_session`, and on each session object elsewhere. It is left out where the web app URL is
  not configured (the hosted server uses the deployment's `WEB_APP_URL`).
- `get_session` reports whether the session is still working, the branch the agent works on, and its
  artifacts, including any pull request. Read what it did with `get_session_events`.

The session and its prompts are attributed to you, with three differences from the web UI:

- Prompts sent with a token do not use your personal MCP connections.
- A session the token starts includes your personal memory only if the token holds
  `memories.manage_own`.
- A session the token starts follows the workspace's provider setting for automated use, since a
  token cannot show that a person is at the keyboard.

A token's `sessions.collaborate` needs `sessions.read`, and the picker adds it. Attachments cannot
be sent with a prompt. Sandbox access stays in the browser: no tool returns the sandbox's editor,
terminal, or tunnel URLs, and the token cannot open a pull request for a session. Ask the agent to
open one in a prompt.

### Session lifecycle and children

- `stop_session` stops only the prompt a session is working on, as the web UI's stop button does.
  Prompts queued behind it then run, and the session takes new ones.
- `archive_session` archives a session, shutting down its sandbox with its state kept. It is refused
  while a prompt is in progress or queued, so wait for the queue to drain (stopping does not clear
  it), and for a cancelled session. `unarchive_session` restores one.
- `rename_session` replaces a session's title.
- `list_session_children` lists the child sessions an agent started from a session, and
  `get_session_child` reads one: its status, artifacts, and recent events, and optionally its final
  response (`include_result`) and a page of its event trajectory (`include_trajectory`,
  `trajectory_limit`, `trajectory_cursor`).

The lifecycle tools need `sessions.lifecycle` with `sessions.read`, which the picker adds; the child
tools need `sessions.read`. No tool calls the routes that delete a session, change who can see it,
bulk-archive, or start, prompt, or cancel a child session, though a prompt can still have the agent
start child sessions from its sandbox.

### Automation writes

- `create_automation` takes a name, instructions, a trigger, and an optional `team_id`, which a
  workspace that requires a team on creation needs. The default trigger is `schedule`, which needs a
  `schedule_cron` and the `schedule_tz` it is read in. The timezone defaults to UTC, which is rarely
  the hour anyone means, so pass your own.
  - Event-driven triggers (`github_event`, `linear_event`, `slack_event`, `sentry`, `webhook`) need
    an `event_type` and usually a `trigger_config` of conditions.
  - A `sentry` trigger also needs `sentry_client_secret`.
  - A `webhook` automation returns the key that calls it, shown once.
  - A recurring schedule may set `max_concurrent_runs` (1–10, default 1): how many scheduled and
    manual firings may be in progress at once.
  - A `github_event` trigger may set `cancel_in_progress`: a new event with the same concurrency key
    as a run of the same automation in progress ends that run, asks its session to stop, and starts
    a new one. Pull request, issue and workflow run events share a key per pull request, issue or
    run; issue comment events have a key per comment, so a new comment starts its own run instead of
    replacing another comment's. A refused event (authorization, grants or provider routing) or a
    repeated delivery of the same event replaces nothing. Runs of other automations on the same pull
    request are not touched. Stopping the session is best effort; if it fails, the old session may
    keep working while the new run starts.
  - A `github_event` trigger on PR Opened, PR Updated or PR Ready for Review may set
    `commit_status_context`, the name of a commit status each run posts on the PR's head commit.
    Posting is best effort: it needs the GitHub App's Commit statuses permission, and a refused post
    is logged (`scheduler.commit_status_failed`) without failing the run.

  The automation is created **enabled**, so a schedule starts firing at its next occurrence. No tool
  edits or pauses an automation, so create it with the schedule it should keep, and fix a mistake in
  the web UI.

- `trigger_automation` runs one now, outside its schedule. It returns the invocation id and its
  child runs; read one with `get_automation_run`. It fails with `409` while the automation already
  has as many firings in progress as its `max_concurrent_runs` allows; a firing counts once however
  many child runs it has. The invocation records its author as `unknown`, since a token does not
  establish whether a person or an agent fired it.

### Skill writes

Both run the control plane's preview-then-confirm handshake inside one tool call. The confirmation
sends the preview's digests back, and the control plane refuses to store anything that no longer
matches.

**That handshake only covers the source moving between the two requests. It is not the web UI's
preview screen.** Your MCP client shows you the repository and ref being requested, never the
content that comes back. Approve a ref the way you would approve running code from it. To read the
content first, import it through the web UI.

- `import_skill_from_git` takes a repository, an optional `ref` and `subdirectory`, and optional
  `assignments`. Without assignments the skill is stored, but no session loads it. It refuses a name
  that already exists.
- `update_skill_from_git` takes a skill id and an optional `ref`. The repository and subdirectory
  come from the skill's recorded source. It pins the write to the revision it read (`If-Match`), and
  reports `revisionCreated: false` when the source had not changed.

## Development

```bash
npm test -w @open-inspect/mcp-server
npm run typecheck -w @open-inspect/mcp-server
npm run build -w @open-inspect/mcp-server
```

The control plane's tests for these routes cover token admission, grant narrowing, and owner
attribution: `packages/control-plane/test/integration/personal-access-token-routes.test.ts`.
