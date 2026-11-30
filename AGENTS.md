# AGENTS.md

Open-Inspect is a background coding agent system that spawns sandboxed dev environments to work on
GitHub repositories. Single-tenant design. Stack: Cloudflare Workers (TypeScript), Modal (Python),
Next.js (React), Terraform.

## Architecture

Three tiers connected by WebSockets:

1. **Web Client** (Next.js on Vercel or Cloudflare Workers via OpenNext) — UI with GitHub OAuth,
   session dashboard, real-time streaming
2. **Control Plane** (Cloudflare Workers + Durable Objects) — session lifecycle, WebSocket hub,
   GitHub/auth integration. Each session is a Durable Object with SQLite storage. Uses D1 for the
   session index, repo metadata, environments, and encrypted secrets.
3. **Data Plane** (Modal, Python) — sandboxed environments running coding agents. Manages sandbox
   creation, snapshots, and repository/environment image builds.

**Bot integrations** — all Cloudflare Workers using Hono:

- `slack-bot` — Slack messages → coding sessions
- `github-bot` — PR review assignments and @mention commands
- `linear-bot` — Linear agent webhooks → coding sessions

**Data flow**: User prompt → web client → control plane DO (WebSocket) → Modal sandbox → streaming
events back through the same WebSocket chain.

### Package Dependency Graph

```
@open-inspect/shared  ←  control-plane, web, slack-bot, github-bot, linear-bot, mcp-server
@open-inspect/control-plane  ←  preview, mcp-server (the tools in src/mcp-tools)
```

**Build `@open-inspect/shared` first** whenever you change shared types. Other packages import from
it at build time.

## Package Overview

| Package         | Lang / Framework                   | Purpose                                                            |
| --------------- | ---------------------------------- | ------------------------------------------------------------------ |
| `shared`        | TypeScript                         | Shared types, auth utilities, model definitions                    |
| `control-plane` | TypeScript / CF Workers + DO       | Session management, WebSocket streaming, GitHub integration        |
| `web`           | TypeScript / Next.js 16 + React 19 | User-facing dashboard, OAuth, real-time UI                         |
| `docs`          | TypeScript / Next.js 16 + Fumadocs | Public user documentation at docs.backgroundagents.dev             |
| `slack-bot`     | TypeScript / CF Workers + Hono     | Slack event handler, session creation                              |
| `github-bot`    | TypeScript / CF Workers + Hono     | PR review and @mention webhook handler                             |
| `linear-bot`    | TypeScript / CF Workers + Hono     | Linear agent webhook handler                                       |
| `mcp-server`    | TypeScript / Node + MCP SDK        | Deprecated local stdio MCP server; the control plane serves `/mcp` |
| `preview`       | TypeScript / Node + Playwright     | Authenticated local preview of web + control plane (dev)           |
| `modal-infra`   | Python 3.12 / Modal + FastAPI      | Sandbox lifecycle, WebSocket bridge to control plane               |

## Common Commands

```bash
# Install & build
npm install
npm run build                                    # all packages
npm run build -w @open-inspect/shared            # shared only (build first!)

# Lint & format
npm run lint:fix                                 # oxlint + Prettier fix
npm run format                                   # Prettier only
npm run typecheck                                # tsc across all TS packages

# Tests — TypeScript (Vitest)
npm test -w @open-inspect/control-plane          # unit tests (node env)
npm run test:integration -w @open-inspect/control-plane  # integration (workerd/Miniflare + real D1)
npm test -w @open-inspect/web
npm test -w @open-inspect/docs
npm run build -w @open-inspect/docs
npm test -w @open-inspect/github-bot
npm test -w @open-inspect/slack-bot
npm test -w @open-inspect/linear-bot
npm test -w @open-inspect/mcp-server

# Tests — Python (pytest)
cd packages/modal-infra && pytest tests/ -v

# Python linting
cd packages/modal-infra && ruff check --fix && ruff format
```

## Testing

For frontend verification without OAuth or production credentials, use the
[authenticated local preview](docs/verification/authenticated-preview.md):
`npm run preview -- --browser agent-browser`. Keep its foreground process alive through your
terminal's persistent session handle, use its named browser context, and stop that owned process
when finished. Any browser, including a person's own or another agent-browser session, signs in with
the per-persona sign-in links it prints. `npm run test:preview` runs the preview's contract tests
and its real-stack browser regressions. Do not invent a login bypass, copy production cookies, or
mock first-party APIs.

All TypeScript packages use **Vitest**; Python uses **pytest** + pytest-asyncio.

### Test file locations

- **control-plane unit**: co-located as `src/**/*.test.ts` — run in Node environment
- **control-plane integration**: separate `test/integration/*.test.ts` — run in workerd via
  `@cloudflare/vitest-plugin` with real D1 bindings
- **web, slack-bot, linear-bot, mcp-server**: co-located `src/**/*.test.ts`
- **github-bot**: separate `test/*.test.ts`
- **modal-infra**: `tests/test_*.py`

### Control-plane integration tests

These run inside a real `workerd` runtime with Miniflare, using the `cloudflareTest()` plugin from
`@cloudflare/vitest-plugin`. Important:

- Integration tests share one D1 instance — use `cleanD1Tables()` or equivalent cleanup in
  `beforeEach`/`afterEach` to avoid cross-test pollution
- D1 migrations from `terraform/d1/migrations/` are applied automatically via
  `test/integration/apply-migrations.ts`
- Helpers in `test/integration/helpers.ts`: `initSession()`, `queryDO()`, `seedEvents()`

## Coding Conventions

### Durations and timeouts

- **Use seconds for Python, milliseconds for TypeScript.** These match each ecosystem's conventions
  (Modal `timeout=` takes seconds; control-plane uses `_MS` suffixes throughout).
- **Encode the unit in the name.** Python: `timeout_seconds`. TypeScript: `timeoutMs`,
  `INACTIVITY_TIMEOUT_MS`. Never use a bare `timeout`.
- **Define each default value exactly once.** Extract to a named constant and import everywhere.
- **Don't restate literal values in comments.** Write `Defaults to DEFAULT_SANDBOX_TIMEOUT_SECONDS`,
  not `Default: 7200`.

### Extending existing patterns

- When threading an existing field through new code paths, evaluate whether the existing design
  (naming, types, units) is correct — don't blindly propagate it. Fix bad names or units in the same
  change rather than spreading the problem.

### Commit messages

Use conventional commits: `feat:`, `fix:`, `docs:`, `refactor:`, `chore:`, `test:`. Keep the subject
under 72 characters. Use the PR body for details, not the commit message.

## Key Gotchas

- **Build order**: always build `@open-inspect/shared` before packages that depend on it.
- **PKCS#8 keys**: Cloudflare Workers require PKCS#8 format for GitHub App private keys — convert
  with `openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt`.
- **Durable Object bindings**: `wrangler deploy` applies a Durable Object migration and its bindings
  in one upload (`scripts/cloudflare-deploy`), so there is no two-phase deploy. Only the service
  bindings between the control plane and the bots need `ENABLE_SERVICE_BINDINGS=false` on an
  environment's first deploy.
- **No production `wrangler.toml`**: Terraform provisions the Worker scripts; the Cloudflare deploy
  (`scripts/cloudflare-deploy/deploy.mjs`) generates each Worker's Wrangler config
  (`wrangler.deploy.json`, gitignored) from the deploy settings.
- **Modal deployment**: from `packages/modal-infra`, run
  `uv run python deploy.py --build-sandbox-image` before `uv run modal deploy deploy.py` (or
  `uv run modal deploy -m src`). Never deploy `src/app.py` directly; it doesn't import function
  modules.
- **Modal image rebuild**: update `CACHE_BUSTER` in `src/images/base.py` to force a rebuild.
- **Modal image builder version**: `IMAGE_BUILDER_VERSION` in `src/images/base.py` pins it for every
  build, because Modal can change the environment default and the `modal` client rejects versions it
  does not know. Raise it together with the client (Dependabot opens `modal` upgrades on their own);
  a test checks that the client knows it.
- **Web platform choice**: set `web_platform = "cloudflare"` in Terraform variables and
  `WEB_PLATFORM=cloudflare` in the deploy settings to deploy the web app to Cloudflare Workers via
  OpenNext instead of Vercel. When using Cloudflare, Vercel credentials are not required (dummy
  defaults are used). `NEXT_PUBLIC_WS_URL` must be available at build time since Next.js inlines
  `NEXT_PUBLIC_*` vars into the client bundle.
- **Repo owners can be nested namespaces**: a `repo_owner` is not always a single segment. GitHub
  owners are (`octocat`), but GitLab subgroups nest (`group/subgroup`), so an owner may contain `/`.
  Only `repo_name` is a single path segment (it's the checkout directory under `/workspace`); the
  owner remains part of the repository identity in clone URLs, API routes, manifests, and storage
  keys. Don't validate or split owners as single segments. Use the shared repository identity
  helpers in TypeScript; where a full `owner/name` string is unavoidable, split on the **last** `/`
  and encode the owner as one API route segment. `repo_config.parse_repositories` accepts `/`-joined
  owners (see `is_safe_repo_owner`).

## CI/CD

Pushing to `main` auto-deploys changed services:

- **Terraform** → provisions D1, KV, R2, Queues, Worker scripts, Vercel projects and sandbox
  artifacts (`terraform-production.yml`; triggers: `terraform/`, sandbox packages)
- **Cloudflare deploy** → Worker code and configuration, D1 migrations, and the web app if
  `WEB_PLATFORM=cloudflare` (`deploy-production.yml`; triggers: Worker, web and shared packages, D1
  migrations, `scripts/cloudflare-deploy/`). It runs after Terraform when Terraform will apply.
- **Vercel** → web app when `web_platform = "vercel"` (triggers: `packages/web/`,
  `packages/shared/`)
- **Docs** → public documentation is deployed by Cloudflare, not by a GitHub Actions workflow
- **Modal** → data plane (triggers: `packages/modal-infra/`, deployed via Terraform apply)
- **Staging** → deployed from pull requests, or a manual run on `main`, after `staging` Environment
  approval (`deploy-staging.yml`); see [terraform/README.md](terraform/README.md#staging)

CI runs lint, typecheck, and tests for all TypeScript and Python packages on every push and PR.

## Further Reading

- [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) — deploy your own instance
- [docs/HOW_IT_WORKS.md](docs/HOW_IT_WORKS.md) — detailed architecture and session lifecycle
- [CONTRIBUTING.md](CONTRIBUTING.md) — contribution guidelines
- [docs/OPENCODE_LOCAL.md](docs/OPENCODE_LOCAL.md) — running OpenCode locally on this repo
- [packages/control-plane/README.md](packages/control-plane/README.md) — API reference, WebSocket
  protocol, D1 schema, security model
- [packages/modal-infra/README.md](packages/modal-infra/README.md) — sandbox internals, Modal
  deployment, endpoint URLs
