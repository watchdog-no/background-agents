# GitHub Integration

Open-Inspect's GitHub integration lets your team start agent work from pull requests. The GitHub Bot
can automatically review new PRs and respond when you mention it in PR comments or inline review
threads.

This guide is for people using the GitHub integration day to day. If you are installing the GitHub
App or deploying the bot worker, start with
[Create GitHub App](../GETTING_STARTED.md#step-3-create-github-app) and
[Complete GitHub Bot Setup](../GETTING_STARTED.md#github-bot-optional).

---

## Quick Start

1. Make sure the GitHub App is installed on the repository.
2. To get an automatic review, open a non-draft PR in a repository where auto-review is enabled.
3. To ask for analysis or a reply, mention the bot in a PR comment:
   ```text
   @my-app[bot] can you explain why the checkout test is failing?
   ```
4. For line-specific discussion, mention the bot in an inline PR review comment.
5. Watch for the eyes reaction, which means the bot accepted the request.
6. Open the Open-Inspect web app to watch the full session.

---

## Supported Workflows

| Workflow                  | How it works                                                               |
| ------------------------- | -------------------------------------------------------------------------- |
| Auto-review new PRs       | Review non-draft PRs when they are opened, if auto-review is enabled       |
| Respond to PR comments    | Mention the bot in a PR conversation comment                               |
| Respond to review threads | Mention the bot in an inline review comment                                |
| Post back to GitHub       | Submit a PR review, reply to a review thread, or post a PR summary comment |
| Customize behavior        | Set repository scope, trigger users, models, and custom instructions       |

To start a review, use auto-review, request a review from the bot, or post a review command as a PR
conversation comment: `/oi-review`, or a mention of the bot followed by `review` (for example
`@my-app[bot] review`). On a PR the bot has already reviewed, GitHub's re-request button on that
reviewer also starts a fresh review; with a [separate reviewer App](#optional-separate-reviewer-app)
the button names the reviewer App, and both logins are accepted.

A review command starts the same review a review request does, under the same trigger-user and team
checks, and replaces an in-flight review of the PR. It exists because GitHub's API cannot request a
review from a GitHub App, so an automation or agent that pushes a fix has no other way to ask for a
fresh review. `/oi-review` needs no mention, which GitHub does not autocomplete for an App's bot
login. The command must be the whole comment, and it only triggers the review: its text is not
passed to the agent. A comment with anything else in it is not a command: with a mention, it is an
ordinary `@mention` request, including `review` followed by more words; without one, the bot ignores
it.

---

## Automatic PR Reviews

**Auto-review new PRs** is the deprecated, workspace-owned review-on-open path. It still works and
does not use mention team routing. For team-owned event-driven reviews, use a GitHub Event
automation owned by the intended team instead. Deprecation does not disable the existing setting.

### When It Runs

When **Auto-review new PRs** is enabled, Open-Inspect starts a review session for newly opened,
non-draft PRs in enabled repositories. The agent inspects the PR diff and posts a GitHub review.

### When It Skips

Auto-review is skipped when:

- The PR is a draft
- The PR was opened by the GitHub App bot itself without its login explicitly allowed as a trigger
- The repository is outside the configured GitHub Bot scope
- The PR opener is not allowed to trigger the bot
- Auto-review is disabled globally or for that repository

Converting a draft PR to ready for review does not start the same auto-review path. If you need a
follow-up after a draft becomes ready, mention the bot in a PR comment.

### What It Posts

The agent can submit a general review comment, approve the PR, request changes, or add inline review
comments when useful.

### Review Status

A review request or auto-review also writes an `open-inspect/review` commit status on the PR's head
commit, linked to the review's session:

| State     | When                                                                                     |
| --------- | ---------------------------------------------------------------------------------------- |
| `pending` | The review's session exists and its prompt is about to be sent                           |
| `success` | The review's turn completed, whatever the review concluded                               |
| `failure` | The turn did not finish (sandbox lost, timed out, cancelled) or the prompt never arrived |

The GitHub bot writes `pending` with the main App's token and hands the head commit to the control
plane with the review prompt; the control plane replaces it when the prompt ends. `success` means
the agent's turn ended, not that a review was published. The status is fixed at the head commit the
review was triggered on: a later push leaves the new head without one until its own review.

When a newer review of the same PR replaces an earlier one on the same head, the earlier review's
completion leaves the newer review's status alone. GitHub statuses have no compare-and-swap, so two
reviews of the same head that race within moments can still leave a transient wrong state, which the
surviving review's completion corrects.

The status needs the App's **Commit statuses: Read & write** permission and the GitHub bot's
`WEB_APP_URL` (the Cloudflare deploy sets it). Without either, reviews run without a status; a
missing permission costs one refused write per review and is never retried. Branch protection can
require the `open-inspect/review` context. `@mention` sessions and GitHub Event automations write no
review status.

When a review request or auto-review starts a new review session, Open-Inspect attempts to cancel
the previous review session for that PR. Cancellation is best effort, so both reviews can run for a
while: the older session may finish a turn it had already started, and if the cancel fails the new
review still runs, the older session is refused any further review prompt from the bot, and the
cancel is retried when the PR's next review starts. `@mention` sessions are independent of reviews
and are never cancelled this way.

An explicitly allowed App bot can trigger review of its own PR. By default, that self-review can
only comment, not approve or request changes: GitHub does not allow a PR author to approve their own
PR. An optional separate reviewer App lets the review approve those PRs instead. Reviews of PRs
authored by the reviewer App itself still only comment. Allowing the login only passes the bot's
trigger gate: the request still acts as the App's bot account, which cannot sign in on the web, so
Open-Inspect admits it only if that account is already known to the workspace or unsafe allow-all is
in effect (see [Bot enrollment](../AUTH.md#bot-enrollment)). Pull requests that an automation run's
own prompt opens are authored by the App (see [Commit Signing](#commit-signing)), so auto-review
skips them by default, and without a reviewer App any review the bot submits on them can only
comment.

### Optional Separate Reviewer App

Create a second GitHub App with only **Pull requests: Read & write** (GitHub also grants the
mandatory Metadata read permission). Disable its webhooks and install it on the repositories you
want reviewed. The main App continues to receive webhook events and handle other GitHub operations;
the second App is only the review-submission identity.

Set all four Cloudflare deploy settings together, or leave all four empty (in `deploy.env` or the
GitHub Environment; see `scripts/cloudflare-deploy/deploy.env.example`):

- `GH_REVIEWER_APP_ID`: the second App's ID
- `GH_REVIEWER_APP_PRIVATE_KEY`: its private key in PKCS#8 PEM format
- `GH_REVIEWER_APP_INSTALLATION_ID`: its installation ID
- `GH_REVIEWER_USERNAME`: its exact bot login, such as `my-reviewer[bot]`

The deploy binds the three credentials to the control plane (`GITHUB_REVIEWER_APP_*`) and the login
to the GitHub bot (`GITHUB_REVIEWER_USERNAME`). For other deployments, configure the same four
values on their respective services. A login without all three credentials stops every review, while
credentials without the login leave reviews on the main App's identity.

The agent fetches a short-lived installation token from
`GET /sessions/:id/review-token?repository=<owner>/<name>` using its sandbox token immediately
before submitting the review, naming the repository it is about to review. The route authenticates
the caller against that session, issues the token only to sessions the GitHub bot created for a
review request or auto-review (an `@mention` session, or any other session's sandbox, gets 403),
issues it only while that session is processing the GitHub bot's own review prompt (a follow-up
prompt from a collaborator, whether from the web, a personal access token, Slack or Linear, cannot
mint it, and neither can a session with no prompt in progress), and scopes it to the repository
under review, which must be a member of the session (otherwise 403) within the owner team's
repository grants. The token is minted with only the `pull_requests: write` permission, and
responses carry `Cache-Control: no-store`. Only the review POST of an auto-review or a review
request uses this credential; `@mention` responses and every other GitHub call keep their existing
credential. With no reviewer App configured, the endpoint returns 404 and the prompt omits the token
fetch. When the GitHub bot has a reviewer login, any token-fetch failure, including that 404 from
missing or partial reviewer credentials, stops the review: the agent does not retry the POST with
any other credential and instead reports the failure in its final response.

Before enabling a reviewer App, consider two consequences:

- **No human needs to be involved in an approval.** An automation run can open a PR as the main App
  and the reviewer App can then approve it. If your branch protection or rulesets count approvals
  from GitHub Apps toward required reviews, such a PR can satisfy them with no person reviewing it.
  Keep a human-review requirement (for example, CODEOWNERS review) where that matters.
- **App-authored PRs are still gated by trigger users.** Auto-review runs on a PR's `opened` event,
  whose sender, for a PR the main App opened, is the App's bot login, and the trigger-user gate
  applies to that login as to any other sender: with an allowlist, the PR is auto-reviewed only when
  the App's bot login is in `allowedTriggerUsers`; without one, only when it is in
  `additionalTriggerUsers`. The write-permission check never admits an App: an App is not a
  repository collaborator, so GitHub reports its permission as `none`. A review request on such a PR
  from a user who passes the gate still starts a review, and with a reviewer App configured that
  review can approve. To keep App-authored PRs from being approved, leave the App's login out of
  both lists and do not request reviews on them, or leave the reviewer App unconfigured (the main
  App's reviews of its own PRs then submit `COMMENT`). Adding a reviewer App does not change which
  PRs are reviewed, only which identity submits the review.

---

## `@Mention` Actions

### PR Conversation Comments

Mention the GitHub App bot in a PR conversation comment to ask for analysis, a follow-up answer, or
a GitHub reply:

```text
@my-app[bot] can you explain why this retry path is failing?
```

Open-Inspect strips the bot mention before sending the request to the agent. The rest of the comment
becomes the prompt.

### Model and Reasoning Overrides

Start the request with `!model` or `!reasoning` to override the configured model or reasoning effort
for the session that comment starts:

```text
@my-app[bot] !model openai/gpt-5.6-sol !reasoning high investigate the flaky test
```

The flags use the same syntax as Slack: each accepts a space or colon before its value (such as
`!model:anthropic/claude-sonnet-5-5` or `!reasoning:max`), and any flags must appear together at the
start of the request, right after the bot mention. Flags later in the comment are treated as part of
the request. Models must be enabled under **Settings > Models**, and the reasoning value must be
supported by the selected model. A model flag without `!reasoning` keeps the configured reasoning
effort when the new model supports it, and otherwise uses the model's default.

If a flag is invalid, the bot replies with a PR comment explaining why and does not start a session.
Flags work in PR conversation comments and inline review threads. Auto-reviews and review requests
always use the configured model.

If the configured **Agent harness** cannot run the resolved model, the bot replies on the PR and
creates no session; it does not switch to OpenCode. Retry a mention with a compatible `!model`,
update the default model, or change the GitHub integration harness.

### Inline Review Threads

When you mention the bot in a PR review thread, Open-Inspect includes the file path and diff context
from that thread. The agent can reply directly to the review thread and can also post a summary
comment on the PR.

### Current Branch Behavior

Comment-triggered sessions currently start from the repository default branch, not the PR head
branch. Use them for responses and review-thread discussion rather than asking the agent to push
commits to the existing PR branch.

Each accepted GitHub webhook starts a new Open-Inspect session. GitHub comments do not continue an
existing session the way Slack thread replies do. The agent still reads the current PR conversation
when it needs context.

Comment-triggered actions only run on pull requests. Mentions on ordinary GitHub issues are ignored.
Comments from the bot itself are also ignored so the bot does not respond to its own output.

### Team Routing for Mentions

Before creating a mention session, the bot asks the control plane for ownership using the numeric
GitHub repository ID and PR number. Routing follows this order:

1. If the PR is linked to an existing Open-Inspect session, use that session's owning team (or
   workspace ownership). This is only a routing hint: it neither resumes nor grants access to that
   session, including a private one.
2. Otherwise, resolve the sender's linked GitHub identity and current teams with a repository or
   installation grant covering the triggering repository. Exactly one eligible team wins.
3. If multiple teams qualify, use the sender's most recent session on that repository in a still
   eligible team. If none resolves the ambiguity, use workspace ownership. Missing identity or no
   eligible team also falls back to workspace ownership.

A route lookup failure stops the request rather than guessing workspace ownership. GitHub trigger
gates still run, and session creation separately checks membership, team state, and repository
grants. A configured default environment is used only when ownership is compatible, it includes the
trigger repository, and the sender passes its repository checks; otherwise the target falls back to
the triggering repository. Workspace fallback can still be refused if the workspace requires team
ownership for new sessions.

The runtime default for `TEAMS_ENFORCEMENT` remains `shadow`, not `on`; routing a session to a team
does not imply full team-read isolation in that mode.

---

## What You See

### Acknowledgment

When a GitHub request is accepted, the bot adds an eyes reaction. That reaction is best-effort; if
GitHub rejects the reaction, the session can still start.

### GitHub Output

For auto-review workflows, the agent posts the review result back to the PR. Depending on what it
finds, that may be a general review comment, an approval, a request for changes, or inline review
comments.

For `@mention` workflows, the agent posts a PR comment summarizing its response or answering the
question. If the request came from an inline review thread, the agent may also reply in that thread.

GitHub does not receive the same managed completion message that Slack receives. After the initial
eyes reaction, GitHub-facing output is written by the agent from inside the session. Use the
Open-Inspect web app to watch live progress, inspect logs, or see artifacts.

---

## Settings

Open the web app and go to **Settings > Integrations > GitHub** to configure the GitHub Bot.

### Defaults and Scope

| Setting                  | What it controls                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------- |
| Default model            | Model used for GitHub-started sessions when a repository does not override it         |
| Default reasoning effort | Reasoning depth used with the selected default model                                  |
| Agent harness            | Harness that runs GitHub-started sessions (OpenCode default, or Claude Agent)         |
| Auto-review new PRs      | Whether new non-draft PRs should be reviewed automatically                            |
| Repository Scope         | Whether the bot responds in all accessible repositories or only selected repositories |
| Allowed Trigger Users    | Who can trigger the bot from GitHub                                                   |
| Additional trigger users | Logins allowed on top of **All users with write access**, such as a GitHub App's bot  |

If no GitHub Bot settings are configured, Open-Inspect uses permissive defaults: all repositories
available to the GitHub App are in scope, auto-review is enabled, and users with write, maintain, or
admin access to the repository can trigger the bot.

If repository scope is set to **Selected repositories** and no repositories are selected, direct
GitHub Bot workflows are disabled. If **Only specific users** is selected and the user list is
empty, no one can trigger direct bot workflows for that scope.

With **All users with write access**, the bot asks GitHub for the sender's collaborator permission.
That check never admits a GitHub App, whose bot login has no collaborator role, so list such logins
under additional trigger users (`additionalTriggerUsers`). A listed login skips the permission check
for the trigger repository and for the other repositories of an environment session, as an **Only
specific users** entry does. The list is ignored while **Only specific users** is selected, because
that list is complete. It is set in the global settings; a repository override set through the API
is kept when the repository's other overrides are saved.

These settings do not gate GitHub event automations. Automations are matched separately by their
repository, event type, enabled state, and trigger conditions. A pull request that an automation
run's own prompt opens is authored by the GitHub App, so its PR Opened event carries the App bot
login (for example `my-app[bot]`) as actor, not the automation's executor; an **Actor** condition
that names the executor no longer matches that event.

Event automations match the numeric GitHub repository ID, not just `owner/name`, and retain the
automation's saved owning team rather than using the mention sender's team. A team-owned automation
needs a current grant covering that repository at admission and launch. Losing the grant prevents a
run; restoring it allows a later event to run, not a replay of previously skipped events. Repository
renames retain identity through the numeric ID, while run targets use the event's current owner and
name. These checks are independent of the deprecated workspace auto-review setting.

### Upgrading to Repository-ID Routing

Upgrade the GitHub bot and control plane together. The control plane rejects event envelopes without
a numeric repository ID, so an older bot's events are not routed. Automations saved before
repository IDs were recorded no longer match events by name; open each one, reselect its
repositories, and save to resolve their IDs.

### Models and Instructions

| Setting                     | What it controls                                                                   |
| --------------------------- | ---------------------------------------------------------------------------------- |
| Model and reasoning effort  | Model and reasoning depth for GitHub-started sessions, when configured             |
| Agent harness               | Harness for GitHub-started sessions; incompatible models are refused               |
| Code Review Instructions    | Extra guidance appended to PR review prompts                                       |
| Comment Action Instructions | Extra guidance appended to `@mention` action prompts                               |
| Repository Overrides        | Per-repository overrides for model, harness, reasoning, instructions, and behavior |

Repository overrides take priority over global defaults for the repository they apply to. Omitted
harness and model fields inherit individually from the global settings. If neither level sets a
harness, it is OpenCode; if neither sets a model, sessions use the deployment default model. A
[`!model` or `!reasoning` flag](#model-and-reasoning-overrides) at the start of a mention overrides
the corresponding model or effort setting for that one session, not the harness.

Explicitly choosing a restricted harness such as **Claude Agent** requires a compatible default
model at the same settings level (global or repository), not an inherited model. The settings form
and control plane reject a missing model or an incompatible pair at that level. **Use system
default** is not offered when explicitly choosing Claude Agent. Save validation does not check the
merged global/repository pair: a model-only repository override can inherit an incompatible global
harness, in which case the bot refuses the launch.

### Commit Signing

Open-Inspect can sign normal agent-created commits with one deployment-wide OpenSSH Ed25519 key. The
identities remain deliberately separate:

| Git/GitHub role      | Identity                                                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commit author        | The trusted prompting GitHub user, when available; otherwise Open-Inspect                                                                                      |
| Committer and signer | The dedicated Open-Inspect signing account                                                                                                                     |
| Branch pusher        | The existing GitHub App                                                                                                                                        |
| Pull request author  | The GitHub App for an automation run's own prompts (not sessions its agent spawns); otherwise the prompting user's OAuth identity when available, else the App |

This makes the signature an attestation by the Open-Inspect deployment, not a cryptographic claim
that the attributed user personally signed the commit. GitHub repository rules remain the
server-side enforcement boundary for rejecting unsigned commits.

To configure signing, open **Settings > Integrations > GitHub > Commit signing**:

1. Create or recover a dedicated GitHub account for the signing identity. It does not need
   repository access because the GitHub App continues to push branches.
2. Generate an unencrypted OpenSSH Ed25519 key and add its public key to that account as a **signing
   key**.
3. Enter the fixed committer name/email and private key in the write-only form. The committer email
   must belong to the dedicated account.
4. Save, then exercise a normal commit and a history rewrite in a non-critical repository before
   requiring signed commits.

The private key is encrypted in the control-plane database. The settings page reads back only the
derived public key, fingerprint, fixed identity, and last update time; it never repopulates the
private-key field. Sandboxes receive only the public key. For each commit, a stateless Git signer
derives its fingerprint from that public key and sends the bounded unsigned commit buffer to the
authenticated control-plane signing endpoint. The control plane decrypts the active key in
request-local memory and returns a complete `git`-namespace SSH signature. The private key is never
delivered to a sandbox file, environment, process, or provider snapshot.

The unsigned commit buffer contains Git headers, author/committer identities, and the commit
message. It does not contain file contents or diffs. Open-Inspect does not interpret, retain, or log
the buffer and does not maintain a signature ledger.

For rotation, register the replacement public key on GitHub before replacing the private key in
Open-Inspect, then remove the old public key after existing signing requests drain. A request that
already resolved the old key may complete; later requests for that fingerprint fail and retry after
the next prompt refresh with the new public key. Disabling deletes the active database ciphertext.
Requests that resolve configuration afterward fail closed, and running sandboxes remove Git signing
configuration on their next prompt refresh.

Important limitations:

- GitHub vigilant mode shows attributed commits as **Partially verified** because the author and
  committer are intentionally different.
- GitHub-created merge or squash commits follow the repository's merge-signing behavior; the
  signature on the branch commit does not automatically carry onto a newly created merge commit.
- Commit creation and history rewrites require the control plane to be available. Rewriting multiple
  commits performs one signing round trip per recreated commit, with no unsigned fallback.
- Any process in a live sandbox that can use its session token can ask the control plane to sign an
  arbitrary bounded commit buffer. Remote signing prevents reusable-key extraction; it does not make
  the sandbox trustworthy or add commit-policy enforcement.
- Sessions already running when signing support is deployed must be recreated so they start the
  updated shared runtime. Provider images and snapshots do not need a preinstalled signer wrapper;
  the checked-in launcher is installed with the runtime's other standalone commands during startup.

---

## Admin and Safety Notes

### Access Boundaries

- Repository access is deployment-scoped through the configured GitHub App installation. To restrict
  what Open-Inspect can access, install the GitHub App only on intended repositories and use
  **Repository Scope** for an additional bot-level filter.
- The same GitHub App is used for OAuth and repository access. GitHub App credentials and webhook
  secrets stay server-side.
- By default, trigger access is checked against GitHub repository permission and requires write,
  maintain, or admin access. If you configure **Only specific users**, that list becomes the trigger
  gate for the configured scope.

### Bot Behavior

- Auto-review skips draft PRs. An explicitly allowed App bot can trigger a self-review, which is
  comment-only unless a separate reviewer App submits it. Manual `@mention` triggers still pass the
  repository and user gates, then team routing and creation checks.
- The bot ignores bot-authored comments, ordinary issue comments, and comments that do not mention
  the bot.
- If the bot cannot load its GitHub integration settings, it fails closed and does not start direct
  bot sessions.
- Review and `@mention` sessions never include personal memories; the control plane decides this
  from the calling service. An Autofix turn is not the session owner's prompt, so the agent cannot
  read or save the owner's personal memories during it, and the session stops searching them
  afterwards.

### Prompt Safety

- Initial prompts mark selected GitHub fields as untrusted. Code-review prompts wrap PR title,
  author, branches, and description; comment-triggered prompts wrap the triggering comment.
- Review-thread file and diff context, plus GitHub context later read by the agent, are not
  separately transformed by the bot.
- Webhooks are verified before Open-Inspect acts on them. Duplicate webhook deliveries are
  deduplicated so GitHub retries do not normally create duplicate direct bot sessions.

---

## Troubleshooting

### The bot does not respond to a PR

Check that the GitHub App is installed on the repository and that the GitHub Bot worker is enabled.
Then confirm the webhook URL, webhook secret, subscribed events, and `GH_BOT_USERNAME` in
[Complete GitHub Bot Setup](../GETTING_STARTED.md#github-bot-optional).

Also check **Settings > Integrations > GitHub**. For direct GitHub Bot workflows, the repository may
be outside the selected repository scope, or the triggering user may be outside the allowed user
list.

### Auto-review did not run

The deprecated workspace auto-review only runs for newly opened, non-draft PRs. It is skipped for
draft PRs, disabled repositories, and users who are not allowed to trigger the bot. An App-authored
PR needs the App bot login explicitly allowed (under **Only specific users**, or as an additional
trigger user with **All users with write access**), and its bot account must already be known to
Open-Inspect unless unsafe allow-all is in effect; its self-review can only comment unless a
separate reviewer App submits it.

If a PR was converted from draft to ready for review, mention the bot in a PR comment instead.

### A mention did not start a session

Mentions must be in a pull request conversation comment or PR review thread. Mentions on ordinary
GitHub issues are ignored. Use the bot's full GitHub username, including `[bot]`, such as
`@my-app[bot]`.

### I see an eyes reaction but no follow-up

The eyes reaction acknowledges the request; it is posted before Open-Inspect admits the request and
creates a session. GitHub completion output is posted by the agent, not by a managed bot callback.
The session may still be running, or the agent may have failed after it started. Open the
Open-Inspect web app to inspect the session.

If no session exists, check that the person who triggered the bot (the commenter, review requester,
or PR opener) is already known to Open-Inspect. The bot cannot create an account from a GitHub
profile, so unless unsafe allow-all is in effect, the control plane refuses requests from someone
who has never signed in on the web with GitHub; the refusal is logged and nothing is posted to the
PR. Sign in once on the web, then mention the bot again. See
[Bot enrollment](../AUTH.md#bot-enrollment).

### The wrong model or instructions were used

Check **Settings > Integrations > GitHub**. Repository overrides take priority over global defaults.
Changes apply to new GitHub-triggered sessions. A `!model` or `!reasoning` flag at the start of the
mention overrides both for that session.

### The bot is active in too many repositories

Limit the GitHub App installation to the repositories Open-Inspect should access. You can also set
**Repository Scope** to **Selected repositories** in the GitHub integration settings.
