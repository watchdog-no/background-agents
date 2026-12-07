# Prompt: sync the model catalog with models.dev

Paste everything below the line into an agent session opened on this repository. It is safe to run
repeatedly: it reads first, proposes, and only edits what the report supports.

---

You are keeping Open-Inspect's model catalog current with [models.dev](https://models.dev). Find
models that should be added, models that are deprecated and should be removed, a default model that
has been superseded, and metadata that drifted, then implement the additions, removals, and default
bump.

## 1. Gather facts (do not read models.dev by hand)

The models.dev payload is about 7 MB. Never open it in full. Run the diff script, which compares it
with `MODEL_CATALOG` in `packages/shared/src/models.ts` and prints a short report:

```bash
npm run models:diff                      # fetches https://models.dev/api.json?type=all
npm run models:diff -- --json            # same data, machine-readable
npm run models:diff -- --days 60         # narrower "recent" window (default 120)
npm run models:diff -- --source api.json # use a saved copy instead of fetching
```

Record the printed `Source SHA-256` and retrieval date. For a model you need to look at closely,
query only that entry, for example
`curl -s 'https://models.dev/api.json?type=all' | jq '.openai.models["gpt-6.2-sol"]'`.

For `opencode` and `opencode-go`, models.dev can lag the gateways, so confirm availability against
the live model lists. They are the source of truth for what a key can actually call:

```bash
set -o pipefail   # a failed fetch must fail the pipeline, and an empty list must fail jq -e
curl -fsS https://opencode.ai/zen/v1/models | jq -er '.data[].id'          # Zen -> opencode/<id>
curl -fsS https://opencode.ai/inference/go/v1/models | jq -er '.data[] | select(.type=="chat") | .id'  # Go -> opencode-go/<id>
```

A list counts as evidence only if the fetch succeeded and returned at least one model. If a fetch
fails or comes back empty, treat that list as unavailable: do not remove, skip, or report any model
as missing on its evidence, and list the gap under "could not verify" in the report. When a list is
valid, a shipped model absent from it is broken today, not merely deprecated, and a candidate absent
from it is not yet available, so skip it.

The implemented providers are derived from the catalog's ID prefixes (`anthropic`, `openai`, `xai`,
`opencode`, `opencode-go`, `kimi-code-plan-global`, `zai-coding-plan`, `deepseek`, `google-vertex`
today). A model ID is `<provider>/<models.dev model id>`. The report's sections mean:

- **NEW**: in models.dev, not in the catalog, recent or newer than the shipped member of its family.
  Dated pins, `-latest` aliases, `-free`/`-contributor` tiers, deprecated, non-text, and
  non-tool-calling models are already filtered out.
- **DEPRECATED UPSTREAM**: shipped, but models.dev marks it deprecated. These are removed (rule 6).
  The report suggests the newest same-family model as the replacement and says when that model is
  not in the catalog yet.
- **MISSING UPSTREAM**: shipped, but models.dev no longer lists it. This is only a hint that it was
  retired or renamed; see rule 6 before removing.
- **DEFAULT NEWER**: the `default: true` model has a newer model in the same family (rule 7).
- **EFFORT DRIFT**: the catalog's reasoning efforts differ from models.dev's `effort` option.
- **Upstream is authoritative for deprecation.** If the model's own vendor marks it deprecated on
  any route in models.dev (for example Google on `google-vertex`), treat it as deprecated
  everywhere, even where the gateway does not flag it (a Zen `opencode/*` copy of it). Do not add
  it, and remove it if shipped.
- **Providers we do not implement**: informational only.

## 2. Decide what to implement

Apply these rules in order and write the decision for each NEW model (add / skip, with the reason)
before editing anything.

1. **Skip** specialised or gated variants (for example `-healthcare`), previews with no stable
   release, and aliases of a model already shipped under another ID.
2. **Skip DUPLICATE ROUTE entries on Zen** (`opencode/*` that are also shipped as `anthropic/*`,
   `openai/*`, or `xai/*`). Zen is curated for third-party families (Kimi, GLM, Qwen, MiniMax,
   Gemini, DeepSeek). `opencode-go` mirrors the models Go serves, so a duplicate there is acceptable
   when it is on the live Go list above (`opencode-go/gpt-5.6-luna` and `opencode-go/grok-4.7` are
   precedent). `google-vertex` is exempt from rules 1 and 2 for what it supports: add every NEW
   Gemini model and every NEW Anthropic or Mistral partner model, including beta releases and
   duplicate routes, because Vertex bills the user's own Google Cloud project. Keep Claude's `@`
   version suffix and use the plain model name, with no provider suffix. Skip every other partner
   publisher (`xai/*`, `deepseek-ai/*`, and so on): Vertex accepts request labels only on Google,
   Anthropic, and Mistral models, every Vertex request carries the user's labels, and any other
   model rejects them. Also update `VERTEX_MODEL_IDS` in
   `packages/sandbox-runtime/src/sandbox_runtime/vertex_provider.py` (a test compares it to the
   catalog), `docs/AVAILABLE_MODELS.md`, `choosing-a-model.mdx`, and
   `packages/docs/content/docs/models/google-vertex.mdx`.
3. **First-party providers (`anthropic`, `openai`, `xai`) are always added** when the model is
   generally available. Pick the name and description in the voice of the neighbouring entries.
4. **Reasoning efforts**
   - `opencode` and `opencode-go`: copy the models.dev `effort` values exactly. A model with only a
     `toggle` or `budget_tokens` option gets no `reasoning` block. Efforts here are authoritative,
     and a `Default effort` is only set where the harness already sends one (the Gemini models).
   - `ReasoningEffort` has no `minimal` level, which models.dev lists for the Muse models. Do not
     silently drop it or widen the type. Flag every model affected and stop for the user's decision
     before implementing it: either leave `minimal` out or extend the type and every place that
     enumerates efforts. Do not omit `minimal` and continue on your own. Check this before adding
     any model that lists `minimal`; models without it follow the rules below.
   - `google-vertex`: copy the models.dev `effort` values exactly (the sandbox passes each one to
     OpenCode as the variant name). A toggle-only model gets no `reasoning` block. Set the default
     effort to `high`, or `medium` for the cheapest tier of a family, matching the existing entries.
     Treat EFFORT DRIFT here as advisory, like the first-party providers.
   - `anthropic`, `openai`, `xai`: use the sibling model's shape (same family, previous version) and
     confirm against models.dev. Efforts here are our own contract, so treat EFFORT DRIFT as
     advisory and ask before changing an existing model.
   - `kimi-code-plan-global`, `zai-coding-plan`, `deepseek`: efforts are not forwarded today, so
     omit `reasoning` and leave existing drift alone.
5. **Codex** (`openai/*` only): add a `codex` block only when the pinned native Codex release in
   `packages/sandbox-images/toolchain.json` accepts the model. If you cannot establish that, do not
   add it and say so. Model the block on the same-family sibling (`default`, `additionalEfforts`).
6. **Remove deprecated models.** Every `DEPRECATED UPSTREAM` model is removed from the catalog.
   - Removal must not strand saved preferences, automations, or integrations, so add a mapping for
     each removed model in `retiredModelReplacement` in `models.ts`, pointing at the report's
     suggested same-family replacement. The replacement must be in the catalog: if it is "not in the
     catalog", add it under the rules above first. If it fails those rules, or the report found no
     same-family replacement, add no mapping and say so; the model then falls back to the default.
   - Keep the existing mappings. If a model they point at is itself removed, repoint them at its
     replacement. If it has no replacement, repoint them at the current `default: true` model. Never
     leave a mapping that targets a model that is not in the catalog.
   - Do not remove a model on `MISSING UPSTREAM` alone: models.dev lags and omits models that are
     still served. For `opencode` and `opencode-go`, remove it only when it is also absent from the
     live Zen or Go list above (it is broken today), and only when that list was fetched
     successfully and is not empty. If the fetch failed or was empty, keep the model and report the
     gap. For other providers, do not remove it; list it in the report for a human decision.
   - Never remove the `default: true` model. Move the default first (rule 7).
7. **Bump a superseded default.** When the report prints `DEFAULT NEWER`, move `default: true` to
   the newer same-family model, adding it first under the rules above if it is not in the catalog.
   Only move it to a generally available release, never a preview. Keep the previous default in the
   catalog unless rule 6 removes it. The default must stay in a group with `enabledByDefault: true`.
8. **New providers**: do not implement them. They need credentials, auth, and routing work. Report
   them only if a missing model family is clearly first-party.
9. **`enabledByDefault`** stays as the group already defines it. Do not change it.

If there is nothing to add, remove, or bump, stop and say so. Do not edit files to touch up drift.

## 3. Implement (one atomic change per run)

For every added model, update **all** of these. Tests enforce the alignment, so a missed file fails
CI.

1. `packages/shared/src/models.ts`: add the entry to the right `MODEL_CATALOG` group, in the group's
   existing display order (newest of a family next to its siblings; `opencode-go` mirrors Go's
   order).
2. `packages/shared/src/models.test.ts`: add the ID to the provider's list constant
   (`ANTHROPIC_MODELS`, `OPENAI_MODELS`, `ZEN_MODELS`, `GO_MODELS`, and so on), plus any
   case-specific expectations.
3. `packages/shared/src/harnesses.test.ts`: for a model with a `codex` block, add a row to the
   "Codex pinned native compatibility" table (`[id, defaultEffort, hasMax]`).
4. `packages/sandbox-runtime/tests/fixtures/opencode-gateway-efforts.json`: for a new `opencode/*`
   or `opencode-go/*` model that has efforts, add its ID and effort list. A test compares the file
   to the catalog.
5. `docs/AVAILABLE_MODELS.md` and `packages/docs/content/docs/models/choosing-a-model.mdx`: add a
   row in catalog order to the provider table. For `google-vertex`, also add the model to the table
   in `packages/docs/content/docs/models/google-vertex.mdx`. For a Codex-capable OpenAI model, also
   add a row to the Codex effort table in `choosing-a-model.mdx`. Keep prettier's column alignment.
6. `packages/sandbox-runtime/tests/fixtures/reasoning-models.json`: optional. It is a frozen subset
   of models.dev used by the price tests. Add the model's entry only when a test needs its price or
   shape.
7. `CHANGELOG.md`: add a dated entry at the top (today's date, newest first) in the existing style,
   for example "**GPT-6.2 Astra and Sol.** Adds `openai/gpt-6.2-astra` and `openai/gpt-6.2-sol` to
   the model picker...". Group models released together.

### Removing a model

For every removed model, undo each of the steps above:

1. `models.ts`: delete the entry and add or repoint its `retiredModelReplacement` mapping (rule 6).
2. `models.test.ts`: drop the ID from the provider's list constant and add a case to the retired
   selection test showing the mapping, next to the existing `gpt-5.3-codex` case.
3. `harnesses.test.ts`, `opencode-gateway-efforts.json`, `AVAILABLE_MODELS.md`, and
   `choosing-a-model.mdx` (including the Codex effort table): delete the model's row or entry.
4. Search the repository for the removed ID, for example `git grep -n 'claude-sonnet-4-5'`. Fix any
   non-test reference that would now point at a model that is not in the catalog (docs examples such
   as the `!model` flag in `docs/integrations/` and `packages/docs/content/docs/integrations/`).
   Test fixtures that only use the ID as an opaque string may stay; anything that validates it
   against the catalog must move to a model that is still in it. Leave the frozen
   `reasoning-models.json` and migration SQL alone.
5. `CHANGELOG.md`: say which models were removed and what they map to.

### Bumping the default

1. Move `default: true` in `models.ts`. `DEFAULT_MODEL` and the exactly-one-default check follow.
2. Update every place that names the default: the "deployment default model" sentence in
   `packages/docs/content/docs/models/choosing-a-model.mdx`, and any hard-coded fallback in runtime
   code. Find them with `git grep -n '<old default id>'` and `git grep -n 'DEFAULT_MODEL'`; for
   example the `request.model || "..."` fallback in `packages/control-plane/src/sandbox/client.ts`.
   Do not edit database migration SQL.
3. In the PR description, call out that this changes the model for every session, automation, and
   integration that has no explicit model.

Follow `AGENTS.md`: build `@open-inspect/shared` before dependents, use a conventional commit
(`feat: add <model> model support`, or `feat: remove deprecated models and bump default model`),
keep the subject under 72 characters, and put the detail in the PR body.

## 4. Verify

```bash
npm run build -w @open-inspect/shared
npm test -w @open-inspect/shared
npm run test:integration -w @open-inspect/control-plane   # only if preferences/validation code changed
cd packages/sandbox-runtime && pytest tests/ -q           # fixture and price tests
npm run lint:fix && npm run format
npm run typecheck
npm run models:diff                                       # no DEPRECATED UPSTREAM or DEFAULT NEWER left
```

Every NEW entry still listed must be one you skipped on purpose with a decision recorded in the
report (a skipped model stays absent from the catalog, so it keeps appearing). No NEW entry may
remain that you added or have no decision for.

## 5. Report

Finish with:

- The models.dev retrieval date and `Source SHA-256`.
- A table of every NEW model with the decision (added / skipped) and the reason.
- Models removed, each with the replacement mapping added (or why there is none).
- The default model before and after, or confirmation that it was already current.
- `MISSING UPSTREAM` models you did not remove, and why.
- Effort drift needing a human decision.
- Shipped models missing from a valid live Zen or Go list (these fail at runtime), and any list that
  could not be fetched or was empty.
- Anything you could not verify (especially Codex support).
