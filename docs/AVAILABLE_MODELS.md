# Available Models

Open-Inspect exposes these models in the model picker and integration preferences. The default
enabled set includes Anthropic and OpenAI models. xAI / SuperGrok, OpenCode Zen, OpenCode Go, Kimi
Coding Plan, Z.AI Coding Plan, and DeepSeek models are available but must be enabled in **Settings >
Models**. OpenAI and SuperGrok subscriptions are configured in **Settings > Model Providers**;
OpenCode Zen and OpenCode Go require `OPENCODE_API_KEY`; Kimi Coding Plan requires `KIMI_API_KEY`;
Z.AI Coding Plan requires `ZHIPU_API_KEY`; DeepSeek requires `DEEPSEEK_API_KEY`.

OpenAI, xAI and Anthropic session selectors offer provider policy, any active connected account, and
a specific API key. Automation editors can resolve defaults on each run or pin an account or key.
Slack, GitHub, Linear, and unpinned automation launches use the provider's default connection. For
Anthropic a default account reaches only Claude Agent sessions; a default API key reaches every
harness. GitHub and Linear launches run on the harness chosen in their integration settings, and
Slack launches on the user's App Home harness or the Slack setting, OpenCode by default. An OpenCode
launch uses the API key.

## Harnesses

A session runs on one agent harness, fixed at create. Which models and which Anthropic
authentication a session can use depends on it:

| Harness      | Models            | Anthropic authentication                   |
| ------------ | ----------------- | ------------------------------------------ |
| OpenCode     | every model below | `ANTHROPIC_API_KEY`                        |
| Claude Agent | Anthropic models  | `ANTHROPIC_API_KEY` or a connected account |

See [Using the Claude Agent Harness](CLAUDE_AGENT.md).

## Anthropic

Anthropic models run on both harnesses. A connected Claude subscription (Settings > Provider
Accounts) applies only on the Claude Agent harness; OpenCode sessions use `ANTHROPIC_API_KEY`.

| Model ID                      | Display name      | Description                                        | Reasoning efforts             | Default effort |
| ----------------------------- | ----------------- | -------------------------------------------------- | ----------------------------- | -------------- |
| `anthropic/claude-haiku-4-5`  | Claude Haiku 4.5  | Fast and efficient                                 | high, max                     | max            |
| `anthropic/claude-haiku-5-5`  | Claude Haiku 5.5  | Latest Haiku, fast and efficient                   | low, medium, high, xhigh, max | high           |
| `anthropic/claude-sonnet-4-6` | Claude Sonnet 4.6 | Balanced, fast coding                              | low, medium, high, max        | high           |
| `anthropic/claude-sonnet-5`   | Claude Sonnet 5   | Balanced performance, adaptive thinking            | low, medium, high, xhigh, max | high           |
| `anthropic/claude-sonnet-5-5` | Claude Sonnet 5.5 | Fast and intelligent                               | low, medium, high, xhigh, max | high           |
| `anthropic/claude-sonnet-5-6` | Claude Sonnet 5.6 | Latest Sonnet, fast and intelligent                | low, medium, high, xhigh, max | high           |
| `anthropic/claude-opus-4-6`   | Claude Opus 4.6   | Most capable, adaptive thinking                    | low, medium, high, max        | high           |
| `anthropic/claude-opus-4-7`   | Claude Opus 4.7   | Most capable, adaptive thinking                    | low, medium, high, xhigh, max | high           |
| `anthropic/claude-opus-4-8`   | Claude Opus 4.8   | Most capable, adaptive thinking                    | low, medium, high, xhigh, max | high           |
| `anthropic/claude-opus-5`     | Claude Opus 5     | Most capable, adaptive thinking                    | low, medium, high, xhigh, max | high           |
| `anthropic/claude-opus-5-5`   | Claude Opus 5.5   | Long-running agentic coding                        | low, medium, high, xhigh, max | high           |
| `anthropic/claude-opus-5-6`   | Claude Opus 5.6   | Latest Opus, long-running agentic coding           | low, medium, high, xhigh, max | high           |
| `anthropic/claude-fable-5`    | Claude Fable 5    | Most powerful, new tier above Opus                 | low, medium, high, xhigh, max | high           |
| `anthropic/claude-fable-5-1`  | Claude Fable 5.1  | Demanding reasoning and long-horizon agentic work  | low, medium, high, xhigh, max | high           |
| `anthropic/claude-fable-5-2`  | Claude Fable 5.2  | Latest Fable, demanding reasoning and agentic work | low, medium, high, xhigh, max | high           |

Claude Opus 5.6 and the Claude Fable models require 30-day data retention. An Anthropic organization
under zero data retention gets a 400 error from them unless Anthropic has authorized the
organization; use Claude Opus 5.5 instead.

An existing OpenCode session keeps its sandbox's model list, so start a new session to use a model
added after the session was created.

## OpenAI

OpenAI models support connected ChatGPT provider accounts or `OPENAI_API_KEY` mode. See
[Using OpenAI Models](OPENAI_MODELS.md) for account setup and coexistence details.

| Model ID               | Display name  | Description                                                       | Reasoning efforts                   | Default effort |
| ---------------------- | ------------- | ----------------------------------------------------------------- | ----------------------------------- | -------------- |
| `openai/gpt-5.4`       | GPT 5.4       | Flagship model                                                    | none, low, medium, high, xhigh      | Not set        |
| `openai/gpt-5.5`       | GPT 5.5       | Latest flagship model                                             | none, low, medium, high, xhigh      | Not set        |
| `openai/gpt-5.6-sol`   | GPT 5.6 Sol   | Frontier model for complex professional work                      | none, low, medium, high, xhigh      | medium         |
| `openai/gpt-5.6-terra` | GPT 5.6 Terra | Balanced, cost-efficient everyday work                            | none, low, medium, high, xhigh      | medium         |
| `openai/gpt-5.6-luna`  | GPT 5.6 Luna  | Fast, cost-efficient high-volume workloads                        | none, low, medium, high, xhigh, max | medium         |
| `openai/gpt-6-astra`   | GPT-6 Astra   | Most capable model for complex, demanding work                    | low, medium, high, xhigh, max       | medium         |
| `openai/gpt-6-sol`     | GPT-6 Sol     | Complex coding and agentic workflows                              | none, low, medium, high, xhigh, max | medium         |
| `openai/gpt-6.1-sol`   | GPT-6.1 Sol   | Complex coding, computer use, and professional work               | low, medium, high, xhigh, max       | medium         |
| `openai/gpt-6.1-terra` | GPT-6.1 Terra | Visual reasoning, computer use, and natural writing               | none, low, medium, high, xhigh, max | medium         |
| `openai/gpt-6.2-astra` | GPT-6.2 Astra | Most capable model for your hardest projects                      | low, medium, high, xhigh, max       | medium         |
| `openai/gpt-6.2-sol`   | GPT-6.2 Sol   | Efficient everyday model for coding and agents                    | low, medium, high, xhigh, max       | medium         |
| `openai/gpt-6.3-astra` | GPT-6.3 Astra | Flagship reasoning model for complex coding, design, and research | low, medium, high, xhigh, max       | medium         |
| `openai/gpt-6-luna`    | GPT-6 Luna    | Efficient model for focused, high-volume tasks                    | none, low, medium, high, xhigh, max | medium         |

## xAI / SuperGrok

Grok models support connected SuperGrok provider accounts or `XAI_API_KEY` mode and are disabled by
default. See [Using Grok with a SuperGrok Subscription](GROK_MODELS.md) for setup and rollout
instructions.

| Model ID             | Display name   | Description                                     | Reasoning efforts        | Default effort |
| -------------------- | -------------- | ----------------------------------------------- | ------------------------ | -------------- |
| `xai/grok-4.5`       | Grok 4.5       | Grok for chat, coding, and agentic tools        | low, medium, high        | high           |
| `xai/grok-4.6`       | Grok 4.6       | Grok for chat, coding, and agentic tools        | low, medium, high, xhigh | high           |
| `xai/grok-4.7`       | Grok 4.7       | Latest Grok for chat, coding, and agentic tools | low, medium, high, xhigh | high           |
| `xai/grok-build-0.1` | Grok Build 0.1 | Coding model for SuperGrok subscribers          | Not configurable         | N/A            |

## OpenCode Zen

OpenCode Zen models require `OPENCODE_API_KEY` as a global or repository secret. Zen is
pay-per-token against `https://opencode.ai/zen/v1`.

Reasoning efforts on Zen and Go models are the effort levels the models.dev catalog lists for each
model. A model the catalog marks only as reasoning on or off, such as LongCat 2.0, has none. Most
have no default effort, so the gateway's own default applies unless the session has one. That
includes an effort carried over from an earlier message, a saved Slack preference or a parent
session, which is sent whenever the new model supports that level. The Gemini models default to
high, the thinking level OpenCode already sends for them when none is chosen.

models.dev also lists a `minimal` effort for the Muse models. Open-Inspect has no `minimal` level,
so the Muse entries offer the levels above it.

| Model ID                                  | Display name                   | Description     | Reasoning efforts             | Default effort |
| ----------------------------------------- | ------------------------------ | --------------- | ----------------------------- | -------------- |
| `opencode/kimi-k3`                        | Kimi K3                        | Moonshot AI     | low, high, max                | Not set        |
| `opencode/kimi-k3.1-pro`                  | Kimi K3.1 Pro                  | Moonshot AI     | low, high, max                | Not set        |
| `opencode/kimi-k3.1-pro-fast`             | Kimi K3.1 Pro Fast             | Moonshot AI     | low, high, max                | Not set        |
| `opencode/minimax-m3`                     | MiniMax M3                     | MiniMax         | Not supported                 | N/A            |
| `opencode/minimax-m3.1-flash`             | MiniMax M3.1 Flash             | MiniMax         | low, medium, high, xhigh, max | Not set        |
| `opencode/qwen3.8-max`                    | Qwen3.8 Max                    | Alibaba Cloud   | low, medium, xhigh            | Not set        |
| `opencode/qwen3.8-flash`                  | Qwen3.8 Flash                  | Alibaba Cloud   | low, medium, xhigh            | Not set        |
| `opencode/qwen3.8-omni-flash`             | Qwen3.8 Omni Flash             | Alibaba Cloud   | none, low, medium, xhigh      | Not set        |
| `opencode/glm-5.3`                        | GLM 5.3                        | Z.ai            | low, high, max                | Not set        |
| `opencode/glm-5.3-fast`                   | GLM 5.3 Fast                   | Z.ai            | low, high, max                | Not set        |
| `opencode/glm-5.3-flash`                  | GLM 5.3 Flash                  | Z.ai            | low, high, max                | Not set        |
| `opencode/deepseek-v4.1-flash`            | DeepSeek V4.1 Flash            | DeepSeek        | low, high, max                | Not set        |
| `opencode/deepseek-v4.1-flash-fast`       | DeepSeek V4.1 Flash Fast       | DeepSeek        | low, high, max                | Not set        |
| `opencode/deepseek-v4.1-flash-ultra-fast` | DeepSeek V4.1 Flash Ultra Fast | DeepSeek        | low, high, max                | Not set        |
| `opencode/mistral-large-4`                | Mistral Large 4                | Mistral AI      | none, high                    | Not set        |
| `opencode/muse-ember-1.0`                 | Muse Ember 1.0                 | Meta            | low, medium, high, xhigh, max | Not set        |
| `opencode/muse-wonder-1.0`                | Muse Wonder                    | Meta            | low, medium, high, xhigh, max | Not set        |
| `opencode/muse-spark-1.3`                 | Muse Spark 1.3                 | Meta            | low, medium, high, xhigh      | Not set        |
| `opencode/gemini-4-neon`                  | Gemini 4 Neon                  | Google          | low, medium, high, xhigh      | high           |
| `opencode/gemini-4-hydrogen`              | Gemini 4 Hydrogen              | Google          | low, medium, high, xhigh      | high           |
| `opencode/gemini-4-carbon`                | Gemini 4 Carbon                | Google          | low, medium, high             | high           |
| `opencode/gemini-3.8-flash`               | Gemini 3.8 Flash               | Google          | low, medium, high             | high           |
| `opencode/amazon-ergo-1.0`                | Amazon Ergo 1.0                | Amazon          | low, medium, high, xhigh, max | Not set        |
| `opencode/hy4`                            | Hy4                            | Tencent Hunyuan | none, high                    | Not set        |
| `opencode/nemotron-3.5-super-vl`          | Nemotron 3.5 Super VL          | NVIDIA          | Not supported                 | N/A            |

## OpenCode Go

[OpenCode Go](https://opencode.ai/docs/go/) is a flat-rate subscription over the same credential as
Zen: one `OPENCODE_API_KEY` global or repository secret serves both. Go routes to a separate gateway
(`https://opencode.ai/zen/go/v1`) and bills against the subscription's rolling usage allowance
instead of per token, so a key without an active Go subscription fails on `opencode-go/*` models
while still working on `opencode/*` ones.

Usage is capped on three rolling windows — 20% of the monthly allowance per 5 hours, 50% per week,
100% per month. Allowances differ per model, so an unattended session pinned to a Go model can
exhaust its window and fail mid-run; keep Go models off unattended Slack, GitHub, Linear, and
automation launches unless you accept that.

The catalog mirrors the non-deprecated chat model list Go publishes under
[Endpoints](https://opencode.ai/docs/go/#endpoints), in the same order.

| Model ID                               | Display name             | Description     | Reasoning efforts                   | Default effort |
| -------------------------------------- | ------------------------ | --------------- | ----------------------------------- | -------------- |
| `opencode-go/grok-4.7`                 | Grok 4.7                 | xAI             | low, medium, high, xhigh            | Not set        |
| `opencode-go/gpt-6-luna`               | GPT-6 Luna               | OpenAI          | none, low, medium, high, xhigh, max | Not set        |
| `opencode-go/gpt-5.6-luna`             | GPT 5.6 Luna             | OpenAI          | none, low, medium, high, xhigh, max | Not set        |
| `opencode-go/claude-haiku-5-5`         | Claude Haiku 5.5         | Anthropic       | low, medium, high, xhigh, max       | Not set        |
| `opencode-go/glm-5.4`                  | GLM 5.4                  | Z.ai            | low, high, max                      | Not set        |
| `opencode-go/glm-5.3-fast`             | GLM 5.3 Fast             | Z.ai            | low, high, max                      | Not set        |
| `opencode-go/glm-5.3-flash`            | GLM 5.3 Flash            | Z.ai            | low, high, max                      | Not set        |
| `opencode-go/glm-5.3`                  | GLM 5.3                  | Z.ai            | low, high, max                      | Not set        |
| `opencode-go/kimi-k3.1-pro`            | Kimi K3.1 Pro            | Moonshot AI     | low, high, max                      | Not set        |
| `opencode-go/kimi-k3.1-pro-fast`       | Kimi K3.1 Pro Fast       | Moonshot AI     | low, high, max                      | Not set        |
| `opencode-go/kimi-k3`                  | Kimi K3                  | Moonshot AI     | max                                 | Not set        |
| `opencode-go/longcat-2.5`              | LongCat 2.5              | Meituan         | Not supported                       | N/A            |
| `opencode-go/deepseek-v4.1-flash`      | DeepSeek V4.1 Flash      | DeepSeek        | low, high, max                      | Not set        |
| `opencode-go/deepseek-v4.1-flash-fast` | DeepSeek V4.1 Flash Fast | DeepSeek        | low, high, max                      | Not set        |
| `opencode-go/deepseek-v4-pro`          | DeepSeek V4 Pro          | DeepSeek        | high, max                           | Not set        |
| `opencode-go/mimo-v2.6-pro`            | MiMo V2.6 Pro            | Xiaomi          | Not supported                       | N/A            |
| `opencode-go/mimo-v2.6-flash`          | MiMo V2.6 Flash          | Xiaomi          | Not supported                       | N/A            |
| `opencode-go/minimax-m4`               | MiniMax M4               | MiniMax         | low, medium, high, xhigh, max       | Not set        |
| `opencode-go/minimax-m3.1-flash`       | MiniMax M3.1 Flash       | MiniMax         | low, medium, high, xhigh, max       | Not set        |
| `opencode-go/minimax-m3`               | MiniMax M3               | MiniMax         | Not supported                       | N/A            |
| `opencode-go/qwen4-max`                | Qwen4 Max                | Alibaba Cloud   | low, high, xhigh                    | Not set        |
| `opencode-go/qwen3.8-max`              | Qwen3.8 Max              | Alibaba Cloud   | low, medium, xhigh                  | Not set        |
| `opencode-go/qwen3.8-flash`            | Qwen3.8 Flash            | Alibaba Cloud   | low, medium, xhigh                  | Not set        |
| `opencode-go/qwen3.7-plus`             | Qwen3.7 Plus             | Alibaba Cloud   | high, max                           | Not set        |
| `opencode-go/hy4`                      | Hy4                      | Tencent Hunyuan | none, high                          | Not set        |
| `opencode-go/hy4-flash`                | Hy4 Flash                | Tencent Hunyuan | none, high                          | Not set        |
| `opencode-go/step-5`                   | Step 5                   | StepFun         | Not supported                       | N/A            |

Some of these models are reachable through more than one provider, billed against different
credentials. `opencode-go/grok-4.6` and `xai/grok-4.6` are the same Grok model behind different
gateways, as are `opencode-go/grok-4.7` and `xai/grok-4.7`, `opencode-go/gpt-6-luna` and
`openai/gpt-6-luna`, and `opencode-go/claude-haiku-5-5` and `anthropic/claude-haiku-5-5`; behind
three. Pick the entry whose billing you want.

These models run on the OpenCode harness only — the Claude Agent harness runs Anthropic models
exclusively.

## Kimi Coding Plan

Kimi Coding Plan models require a [Kimi Code membership API key](https://www.kimi.com/code/docs/en/)
in `KIMI_API_KEY` as a global or repository secret. They run on OpenCode's built-in
`kimi-code-plan-global` provider, which calls Kimi's overseas coding endpoint and uses the
membership plan's allowance, separate from Kimi models billed through OpenCode Go. Model and
context-window access depend on the plan: the Highspeed models need Pro or above (Allegretto or
above on legacy plans), and a plan without access returns 403. See Kimi's
[model requirements](https://www.kimi.com/code/docs/en/kimi-code/models.html). Prebuilt images from
before runtime generation 79 may not list these models; rebuild one if a Kimi session reports the
model as not found, then start a new session, because an existing session keeps its sandbox's model
list.

| Model ID                                          | Display name              | Description      | Reasoning efforts | Default effort |
| ------------------------------------------------- | ------------------------- | ---------------- | ----------------- | -------------- |
| `kimi-code-plan-global/k3.1-pro`                  | Kimi K3.1 Pro             | Kimi Coding Plan | Not supported     | N/A            |
| `kimi-code-plan-global/k3.1-pro-highspeed`        | Kimi K3.1 Pro Highspeed   | Kimi Coding Plan | Not supported     | N/A            |
| `kimi-code-plan-global/kimi-for-coding`           | Kimi for Coding           | Kimi Coding Plan | Not supported     | N/A            |
| `kimi-code-plan-global/kimi-for-coding-highspeed` | Kimi for Coding Highspeed | Kimi Coding Plan | Not supported     | N/A            |

## Z.AI Coding Plan

Z.AI Coding Plan models require `ZHIPU_API_KEY` as a global or repository secret.

| Model ID                        | Display name  | Description      | Reasoning efforts | Default effort |
| ------------------------------- | ------------- | ---------------- | ----------------- | -------------- |
| `zai-coding-plan/glm-5.3`       | GLM 5.3       | Z.AI Coding Plan | Not supported     | N/A            |
| `zai-coding-plan/glm-5.3-flash` | GLM 5.3 Flash | Z.AI Coding Plan | Not supported     | N/A            |
| `zai-coding-plan/glm-5.4`       | GLM 5.4       | Z.AI Coding Plan | Not supported     | N/A            |

## DeepSeek

DeepSeek models require `DEEPSEEK_API_KEY` as a global or repository secret.

| Model ID                   | Display name        | Description  | Reasoning efforts | Default effort |
| -------------------------- | ------------------- | ------------ | ----------------- | -------------- |
| `deepseek/deepseek-flash`  | DeepSeek V4.1 Flash | Fast model   | Not supported     | N/A            |
| `deepseek/deepseek-v4-pro` | DeepSeek V4 Pro     | Most capable | Not supported     | N/A            |

## Google Vertex AI

Runs on OpenCode only. Opt-in group. Credential: a Google Vertex AI service account, or keyless
access (application default credentials supplied by the sandbox), connected under Settings > Model
Providers. Setup guide: <https://docs.backgroundagents.dev/models/google-vertex>.

| Model ID                                  | Display name      | Description                                                            | Reasoning efforts                   | Default effort |
| ----------------------------------------- | ----------------- | ---------------------------------------------------------------------- | ----------------------------------- | -------------- |
| `google-vertex/claude-haiku-5-5@default`  | Claude Haiku 5.5  | Fast and efficient, on Google Vertex AI                                | none, low, medium, high, xhigh, max | high           |
| `google-vertex/claude-sonnet-5-5@default` | Claude Sonnet 5.5 | Balanced and intelligent, on Google Vertex AI                          | low, medium, high, xhigh, max       | high           |
| `google-vertex/claude-sonnet-5-6@default` | Claude Sonnet 5.6 | Latest Sonnet, on Google Vertex AI                                     | low, medium, high, xhigh, max       | high           |
| `google-vertex/claude-opus-5-5@default`   | Claude Opus 5.5   | Long-running agentic coding, on Google Vertex AI                       | low, medium, high, xhigh, max       | high           |
| `google-vertex/claude-opus-5-6@default`   | Claude Opus 5.6   | Latest Opus, on Google Vertex AI                                       | low, medium, high, xhigh, max       | high           |
| `google-vertex/claude-fable-5-1@default`  | Claude Fable 5.1  | Demanding reasoning and long-horizon agentic work, on Google Vertex AI | low, medium, high, xhigh, max       | high           |
| `google-vertex/claude-fable-5-2@default`  | Claude Fable 5.2  | Most capable Claude, on Google Vertex AI                               | low, medium, high, xhigh, max       | high           |
| `google-vertex/gemini-4-carbon`           | Gemini 4 Carbon   | Most capable Gemini, on Google Vertex AI                               | low, medium, high                   | high           |
| `google-vertex/gemini-4-neon`             | Gemini 4 Neon     | Balanced Gemini, on Google Vertex AI                                   | low, medium, high, xhigh            | high           |
| `google-vertex/gemini-4-hydrogen`         | Gemini 4 Hydrogen | Cheapest Gemini, on Google Vertex AI                                   | low, medium, high, xhigh            | medium         |
| `google-vertex/gemini-3.8-flash`          | Gemini 3.8 Flash  | Previous-generation fast Gemini, on Google Vertex AI                   | low, medium, high                   | high           |

## Amazon Bedrock

Runs on OpenCode only. Opt-in group. Credential: an Amazon Bedrock API key, or keyless access (the
sandbox's AWS default credentials), connected under Settings > Model Providers. Setup guide:
<https://docs.backgroundagents.dev/models/amazon-bedrock>.

| Model ID                                        | Display name       | Description                                  | Reasoning efforts             | Default effort |
| ----------------------------------------------- | ------------------ | -------------------------------------------- | ----------------------------- | -------------- |
| `amazon-bedrock/global.amazon.ergo-1.0`         | Amazon Ergo 1.0    | Amazon's reasoning model, on Amazon Bedrock  | low, medium, high, xhigh, max | high           |
| `amazon-bedrock/global.amazon.nova-2-lite-v1:0` | Amazon Nova 2 Lite | Fast and affordable, on Amazon Bedrock       | none, low, medium, high       | medium         |
| `amazon-bedrock/amazon.nova-pro-v1:0`           | Amazon Nova Pro    | Balanced multimodal model, on Amazon Bedrock | Not supported                 | N/A            |
| `amazon-bedrock/amazon.nova-micro-v1:0`         | Amazon Nova Micro  | Lowest latency and cost, on Amazon Bedrock   | Not supported                 | N/A            |

## How models are added and removed

The catalog in `packages/shared/src/models.ts` is synced periodically against
[models.dev](https://models.dev) (see
[the catalog sync prompt](prompts/sync-models-from-models-dev.md)). Because models.dev can lag
behind gateway changes, `opencode/*` (Zen) and `opencode-go/*` (Go) entries are also verified
against the live Zen and Go gateway model lists.

### What gets added

Only text-output, tool-calling chat models for already-implemented providers are added; new
providers require separate credential, authentication, and routing support.

- **First-party providers (`anthropic`, `openai`, `xai`):** Generally available releases are always
  added. OpenAI models get Codex harness support only when the Codex release pinned in
  `packages/sandbox-images/toolchain.json` accepts them.
- **OpenCode Zen (`opencode/*`):** Curated for third-party model families served on the live Zen
  gateway (such as Kimi, GLM, Qwen, MiniMax, Gemini, DeepSeek, Mistral, and Muse). Entries that
  duplicate a model already shipped under `anthropic/*`, `openai/*`, or `xai/*` are skipped.
- **OpenCode Go (`opencode-go/*`):** Mirrors the chat models served on the live Go gateway,
  including models also shipped under first-party providers so usage can bill against a Go
  subscription.
- **Other implemented providers:** Eligible generally available models are added without changing
  whether their group has `enabledByDefault`.
- **Skipped:** Dated pins, `-latest` aliases, aliases of models already shipped under another ID,
  `-free` and `-contributor` gateway tiers, previews without a stable release, specialized or gated
  variants (such as `-healthcare`), and non-text or non-tool-calling models.

For `opencode/*` and `opencode-go/*`, reasoning efforts copy models.dev's `effort` values (omitting
`minimal`, which Open-Inspect does not support; models that only expose a thinking toggle or token
budget get no `reasoning` block). For first-party providers, reasoning efforts follow our per-family
contract.

### What gets removed

- **Deprecated upstream:** Every model marked deprecated in models.dev is removed from the catalog.
- **Missing upstream:** A model is not removed solely because it is absent from models.dev, which
  can lag. For `opencode/*` and `opencode-go/*`, a shipped model that is also absent from the live
  gateway list is removed because calls to it fail at runtime.
- **Saved selections:** Each removed model gets a replacement mapping in
  `RETIRED_MODEL_REPLACEMENTS` (`packages/shared/src/models.ts`) pointing to the newest remaining
  model in the same family (or falls back to `DEFAULT_MODEL` if no same-family replacement is in the
  catalog). Existing mappings targeting a newly removed model are repointed so no mapping ever
  targets a removed ID.
- **Deployment default:** The `default: true` model is never removed directly. When a newer
  generally available model supersedes it in the same family, the default moves forward first
  (staying in a group with `enabledByDefault: true`), while the previous default stays in the
  catalog until it is deprecated.
