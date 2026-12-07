/**
 * Contract for Slack and Linear target classification.
 *
 * The bots build the prompt (it needs their own catalog and context) and call the control plane's
 * classify route for their integration; the control plane picks the tool, the model and the
 * provider credential from the integration's settings and calls the provider. This module holds
 * what both sides share: the tool schemas, the classification provider rule, and the route's wire
 * format. Provider transport lives in the control plane only.
 */

import { z } from "zod";
import {
  apiKeyCredentialName,
  getModelProvider,
  isKeylessSubscriptionKind,
  modelProviderIdSchema,
  withIndefiniteArticle,
  type ModelProviderId,
  type ProviderConnection,
} from "./model-providers";
import {
  getModelProviderId,
  getValidModelOrReplacement,
  normalizeModelId,
  type ModelCategory,
} from "./models";

// === Integrations and tools ===

/** Integrations whose bot classifies a launch target through the control plane. */
export const CLASSIFICATION_INTEGRATION_IDS = ["slack", "linear"] as const;
export type ClassificationIntegrationId = (typeof CLASSIFICATION_INTEGRATION_IDS)[number];

export function isClassificationIntegrationId(id: string): id is ClassificationIntegrationId {
  return (CLASSIFICATION_INTEGRATION_IDS as readonly string[]).includes(id);
}

/** Path of an integration's bot-only classify route. */
export function classificationRoutePath(integration: ClassificationIntegrationId): string {
  return `/integrations/${integration}/classify`;
}

export const CLASSIFICATION_CONFIDENCE_LEVELS = ["high", "medium", "low"] as const;
export type ClassificationConfidence = (typeof CLASSIFICATION_CONFIDENCE_LEVELS)[number];

/** Slack target id for a sandbox that clones no repository. */
export const SLACK_NO_REPOSITORY_TARGET_ID = "__no_repository__";

/**
 * A tool the model must call exactly once. `inputSchema` is a JSON schema that sets
 * `additionalProperties: false`, so it serves both as an Anthropic tool `input_schema` and as an
 * OpenAI strict structured-output schema.
 */
export interface ClassificationTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const confidenceJsonSchema = { type: "string", enum: CLASSIFICATION_CONFIDENCE_LEVELS };

export const SLACK_CLASSIFICATION_TOOL: ClassificationTool = {
  name: "classify_target",
  description:
    "Classify which repository, environment, or repository-less sandbox a Slack message needs. " +
    "Use targetId as null when uncertain.",
  inputSchema: {
    type: "object",
    properties: {
      targetId: {
        type: ["string", "null"],
        description: `A repository "owner/name", an environment id ("env_…"), or "${SLACK_NO_REPOSITORY_TARGET_ID}". Use null when unclear.`,
      },
      confidence: confidenceJsonSchema,
      reasoning: {
        type: "string",
        description: "Brief explanation of classification decision.",
      },
      alternatives: {
        type: "array",
        items: { type: "string" },
        description: `Other reasonable repository fullNames, environment ids, or "${SLACK_NO_REPOSITORY_TARGET_ID}", especially whenever clarification may be required.`,
      },
    },
    required: ["targetId", "confidence", "reasoning", "alternatives"],
    additionalProperties: false,
  },
};

export const LINEAR_CLASSIFICATION_TOOL: ClassificationTool = {
  name: "classify_repository",
  description: "Classify which repository an issue belongs to.",
  inputSchema: {
    type: "object",
    properties: {
      repoId: {
        type: ["string", "null"],
        description: "Repository ID (owner/name) if confident, otherwise null.",
      },
      confidence: confidenceJsonSchema,
      reasoning: {
        type: "string",
        description: "Brief explanation.",
      },
      alternatives: {
        type: "array",
        items: { type: "string" },
        description: "Alternative repo IDs when not confident.",
      },
    },
    required: ["repoId", "confidence", "reasoning", "alternatives"],
    additionalProperties: false,
  },
};

/** The one tool each integration classifies with; a bot cannot choose another. */
export const CLASSIFICATION_TOOLS: Record<ClassificationIntegrationId, ClassificationTool> = {
  slack: SLACK_CLASSIFICATION_TOOL,
  linear: LINEAR_CLASSIFICATION_TOOL,
};

const trimmedNonEmpty = z
  .string()
  .transform((value) => value.trim())
  .pipe(z.string().min(1));

const confidenceSchema = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .pipe(z.enum(CLASSIFICATION_CONFIDENCE_LEVELS));

const nullableTargetSchema = z
  .union([z.string(), z.null()])
  .transform((value) => (typeof value === "string" && value.trim() ? value.trim() : null));

/** Blank alternatives are dropped rather than failing an otherwise usable answer. */
const alternativesSchema = z
  .array(z.string().transform((value) => value.trim()))
  .transform((values) => [...new Set(values.filter(Boolean))]);

/**
 * Slack tool output, normalized: ids and text trimmed, a blank target is null, confidence
 * lowercased, blank alternatives dropped and the rest de-duplicated. Parsing an already parsed
 * value returns it unchanged. The reasoning must not be blank: Slack shows it to the requester.
 */
export const slackClassificationOutputSchema = z.object({
  targetId: nullableTargetSchema,
  confidence: confidenceSchema,
  reasoning: trimmedNonEmpty,
  alternatives: alternativesSchema,
});
export type SlackClassificationOutput = z.output<typeof slackClassificationOutputSchema>;

/**
 * Linear tool output, normalized like {@link slackClassificationOutputSchema}, except that a blank
 * reasoning is accepted (trimmed to ""): it is only logged, so it must not discard a usable target.
 */
export const linearClassificationOutputSchema = z.object({
  repoId: nullableTargetSchema,
  confidence: confidenceSchema,
  reasoning: z.string().transform((value) => value.trim()),
  alternatives: alternativesSchema,
});
export type LinearClassificationOutput = z.output<typeof linearClassificationOutputSchema>;

export const CLASSIFICATION_OUTPUT_SCHEMAS = {
  slack: slackClassificationOutputSchema,
  linear: linearClassificationOutputSchema,
} as const;

export type ClassificationOutput<I extends ClassificationIntegrationId> = z.output<
  (typeof CLASSIFICATION_OUTPUT_SCHEMAS)[I]
>;

// === Noop provider ===

/**
 * Prompt marker the noop provider answers: a prompt containing `noop-classify:<target>` gets
 * `<target>` back with high confidence. Without it, noop returns a null target with low
 * confidence, which sends the bot down its clarification path. Only the noop provider reads it.
 */
export const NOOP_CLASSIFY_MARKER = "noop-classify:";

const NOOP_CLASSIFY_MARKER_PATTERN = /noop-classify:(\S+)/;

/** What the noop provider returns for a prompt; the tool's raw (pre-normalization) output. */
export function noopClassificationOutput(
  integration: ClassificationIntegrationId,
  prompt: string
): Record<string, unknown> {
  const target = NOOP_CLASSIFY_MARKER_PATTERN.exec(prompt)?.[1] ?? null;
  const key = integration === "slack" ? "targetId" : "repoId";
  return target
    ? {
        [key]: target,
        confidence: "high",
        reasoning: "Noop classifier: target from the noop-classify marker.",
        alternatives: [],
      }
    : { [key]: null, confidence: "low", reasoning: "Noop classifier.", alternatives: [] };
}

// === Classification providers and the model rule ===

/**
 * Providers the control plane has a classification client for. Classification calls the
 * provider's API directly, so only an API key can serve it; subscriptions never count.
 */
export const CLASSIFICATION_PROVIDER_IDS = [
  "anthropic",
  "openai",
  "google-vertex",
  "amazon-bedrock",
  "noop",
] as const satisfies readonly ModelProviderId[];
export type ClassificationProviderId = (typeof CLASSIFICATION_PROVIDER_IDS)[number];
export const classificationProviderIdSchema = z.enum(CLASSIFICATION_PROVIDER_IDS);

export function isClassificationProvider(
  provider: string | undefined
): provider is ClassificationProviderId {
  return (CLASSIFICATION_PROVIDER_IDS as readonly string[]).includes(provider ?? "");
}

/** Why a classification model cannot be used right now; see {@link checkClassificationModel}. */
export type ClassificationConfigurationIssueCode =
  | "classification_not_configured"
  | "classification_model_unsupported"
  | "provider_not_connected"
  | "provider_selection_unavailable";

export interface ClassificationConfigurationIssue {
  code: ClassificationConfigurationIssueCode;
  /** Written for an admin, so bots and the web can show it as is. */
  message: string;
  provider?: ModelProviderId;
}

export const classificationConfigurationIssueSchema = z.object({
  code: z.enum([
    "classification_not_configured",
    "classification_model_unsupported",
    "provider_not_connected",
    "provider_selection_unavailable",
  ]),
  message: z.string(),
  provider: modelProviderIdSchema.optional(),
});

function providerName(provider: ModelProviderId): string {
  return getModelProvider(provider)?.displayName ?? provider;
}

/**
 * The classification model rule, used on settings save, by the classify route, for the settings
 * status, and by the web picker. A model is usable when it is a catalog model (a retired id
 * resolves to its replacement), its provider has a classification client, and that provider is
 * connected by API key. Returns null when usable.
 *
 * The noop test provider is unsupported when `options.noopEnabled` is false (the control plane
 * passes `isNoopProviderEnabled(env)`). Omitted, noop is supported and counts only where
 * `connections` includes it, which the control plane does only when ENABLE_NOOP_PROVIDER is set.
 */
export function checkClassificationModel(
  model: string | null | undefined,
  connections: readonly ProviderConnection[],
  options: { noopEnabled?: boolean } = {}
): ClassificationConfigurationIssue | null {
  if (!model?.trim()) {
    return {
      code: "classification_not_configured",
      message:
        "No classification model is set. Choose one in the integration's settings to pick targets automatically.",
    };
  }
  const resolved = getValidModelOrReplacement(model);
  const provider = resolved ? getModelProviderId(resolved) : undefined;
  if (
    !resolved ||
    !isClassificationProvider(provider) ||
    (provider === "noop" && options.noopEnabled === false)
  ) {
    const supported = CLASSIFICATION_PROVIDER_IDS.filter((id) => id !== "noop")
      .map(providerName)
      .join(", ");
    return {
      code: "classification_model_unsupported",
      message: `Model "${normalizeModelId(model)}" cannot be used for classification. Choose a model from ${supported}.`,
      ...(provider && provider !== "noop" ? { provider } : {}),
    };
  }
  const connection = connections.find((entry) => entry.id === provider);
  if (connection?.apiKey) return null;
  const name = providerName(provider);
  const credential = withIndefiniteArticle(apiKeyCredentialName(provider));
  const keyless = isKeylessSubscriptionKind(getModelProvider(provider)?.subscription?.kind);
  const reason = connection?.subscription
    ? `needs ${credential} for ${name}: ${keyless ? "keyless access" : "subscriptions"} can't be used for classification`
    : `needs ${credential} for ${name}, and none is connected`;
  return {
    code: "provider_not_connected",
    provider,
    message: `Classification model "${resolved}" ${reason}. Add ${credential} for ${name} under Settings › Model Providers, or choose a model from a provider connected by API key.`,
  };
}

/**
 * The issue for an integration whose `providerSelections` pins an API key (`accountId`) for the
 * classification provider that no longer exists. The classify route refuses with the same code
 * rather than falling back to another key.
 */
export function pinnedApiKeyUnavailableIssue(
  provider: ModelProviderId
): ClassificationConfigurationIssue {
  const name = providerName(provider);
  const credential = apiKeyCredentialName(provider);
  return {
    code: "provider_selection_unavailable",
    provider,
    message: `The ${name} ${credential} this integration is pinned to no longer exists. Choose another under the integration's Authentication setting.`,
  };
}

/**
 * The API key an integration pins for a classification provider, or undefined when it uses the
 * provider's default key. Only an `api_key` selection with an account pins a key; subscription
 * selections are ignored because classification cannot use subscriptions.
 */
export function pinnedClassificationApiKeyId(
  provider: ClassificationProviderId,
  selections:
    | Partial<Record<string, { mode: "api_key" | "provider_account"; accountId?: string }>>
    | undefined
): string | undefined {
  const selection = selections?.[provider];
  return selection?.mode === "api_key" ? selection.accountId : undefined;
}

/**
 * {@link checkClassificationModel} for an integration's stored settings. When the model's provider
 * has no API key and the integration pins one, the pin is reported instead
 * ({@link pinnedApiKeyUnavailableIssue}): adding another key would not restore classification,
 * because the pinned key is still the one used. The classify route and the settings status both
 * use this, so they give the same recovery instructions. A pin whose key is gone while other keys
 * exist is not detected here (the connections don't list keys); callers check it separately.
 */
export function checkClassificationSettings(
  settings:
    | {
        classificationModel?: string | null;
        providerSelections?: Parameters<typeof pinnedClassificationApiKeyId>[1];
      }
    | undefined,
  connections: readonly ProviderConnection[],
  options: { noopEnabled?: boolean } = {}
): ClassificationConfigurationIssue | null {
  const issue = checkClassificationModel(settings?.classificationModel, connections, options);
  if (
    issue?.code === "provider_not_connected" &&
    isClassificationProvider(issue.provider) &&
    pinnedClassificationApiKeyId(issue.provider, settings?.providerSelections)
  ) {
    return pinnedApiKeyUnavailableIssue(issue.provider);
  }
  return issue;
}

export function isClassificationModelSelectable(
  model: string,
  connections: readonly ProviderConnection[]
): boolean {
  return checkClassificationModel(model, connections) === null;
}

/**
 * Model options a classification picker offers: models of classification providers connected by
 * API key, with empty categories dropped. Enabled models (Settings › Models) are not consulted:
 * they govern session pickers. Pass options that include hidden groups only when noop is enabled.
 */
export function filterClassificationModelOptions(
  options: readonly ModelCategory[],
  connections: readonly ProviderConnection[]
): ModelCategory[] {
  return options
    .map((category) => ({
      ...category,
      models: category.models.filter((model) =>
        isClassificationModelSelectable(model.id, connections)
      ),
    }))
    .filter((category) => category.models.length > 0);
}

// === Classify route wire format ===

/**
 * Bound on one upstream provider request made by the classify route, so a stalled model call
 * can't hang message handling.
 */
export const CLASSIFICATION_REQUEST_TIMEOUT_MS = 10_000;

/** Budget a bot gives the classify route: the upstream request plus control-plane overhead. */
export const CLASSIFICATION_ROUTE_TIMEOUT_MS = CLASSIFICATION_REQUEST_TIMEOUT_MS + 5_000;

/** Large enough for a big repository catalog; a cap against using the route as a proxy. */
export const MAX_CLASSIFICATION_PROMPT_CHARS = 200_000;

/** Body of `POST /integrations/{slack,linear}/classify`. */
export const classifyRequestSchema = z.strictObject({
  prompt: z.string().min(1).max(MAX_CLASSIFICATION_PROMPT_CHARS),
});
export type ClassifyRequest = z.infer<typeof classifyRequestSchema>;

function classifyResponseSchema<T extends z.ZodType>(output: T) {
  return z.object({
    /** The tool output, already normalized by the integration's output schema. */
    output,
    provider: classificationProviderIdSchema,
    /** Canonical catalog model id that classified. */
    model: z.string(),
  });
}

/** 200 response of each classify route. */
export const CLASSIFY_RESPONSE_SCHEMAS = {
  slack: classifyResponseSchema(slackClassificationOutputSchema),
  linear: classifyResponseSchema(linearClassificationOutputSchema),
} as const;

export type ClassifyResponse<I extends ClassificationIntegrationId> = z.output<
  (typeof CLASSIFY_RESPONSE_SCHEMAS)[I]
>;

/**
 * Error codes of the classify routes. Configuration codes (409) mean an admin must change
 * settings: bots fall back to asking the user and add the `error` text as an admin notice. The
 * others mean a transient or caller failure: bots fall back without a notice.
 */
export const CLASSIFY_ERROR_CODES = [
  "invalid_request", // 400
  "classification_not_configured", // 409
  "classification_model_unsupported", // 409
  "provider_not_connected", // 409
  "provider_selection_unavailable", // 409
  "provider_auth_failed", // 409: the provider rejected the stored API key (HTTP 401/403)
  "classification_model_unavailable", // 409: the provider has no such model for the key (HTTP 404)
  "classification_failed", // 502: upstream error, timeout, refusal, or malformed output
  "classification_unavailable", // 503: settings or credential storage failure
] as const;
export type ClassifyErrorCode = (typeof CLASSIFY_ERROR_CODES)[number];

export const CLASSIFY_CONFIGURATION_ERROR_CODES = [
  "classification_not_configured",
  "classification_model_unsupported",
  "provider_not_connected",
  "provider_selection_unavailable",
  "provider_auth_failed",
  "classification_model_unavailable",
] as const satisfies readonly ClassifyErrorCode[];
export type ClassifyConfigurationErrorCode = (typeof CLASSIFY_CONFIGURATION_ERROR_CODES)[number];

export function isClassifyConfigurationErrorCode(
  code: string | undefined
): code is ClassifyConfigurationErrorCode {
  return (CLASSIFY_CONFIGURATION_ERROR_CODES as readonly string[]).includes(code ?? "");
}

export const CLASSIFY_ERROR_STATUS: Record<ClassifyErrorCode, 400 | 409 | 502 | 503> = {
  invalid_request: 400,
  classification_not_configured: 409,
  classification_model_unsupported: 409,
  provider_not_connected: 409,
  provider_selection_unavailable: 409,
  provider_auth_failed: 409,
  classification_model_unavailable: 409,
  classification_failed: 502,
  classification_unavailable: 503,
};

/** Error body of the classify routes. */
export const classifyErrorResponseSchema = z.object({
  error: z.string(),
  code: z.enum(CLASSIFY_ERROR_CODES),
  provider: modelProviderIdSchema.optional(),
});
export type ClassifyErrorResponse = z.infer<typeof classifyErrorResponseSchema>;

/**
 * Every classification prompt is bounded by these, whatever the catalog size, so
 * the model never needs a large context. MAX_CLASSIFICATION_PROMPT_CHARS stays the
 * server-side hard limit. A request is classified well from a short list, and the
 * list is cut to the candidates most relevant to the request.
 */
/** Most candidate targets listed in one prompt. */
export const CLASSIFICATION_MAX_CANDIDATES = 50;
/** Most characters each of the request text and the thread context may take. */
export const CLASSIFICATION_CONTEXT_BUDGET_CHARS = 10_000;
/** Target length of a whole prompt: the candidate list and their details fit what the request leaves. */
export const CLASSIFICATION_PROMPT_BUDGET_CHARS = 50_000;

/** Only this much of the query is read when scoring, to bound the work. */
const RELEVANCE_QUERY_MAX_CHARS = 50_000;

function relevanceTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 2)
  );
}

export interface RelevantCandidates<T> {
  selected: T[];
  total: number;
}

/**
 * Pick up to `maxCount` candidates most relevant to `query`, whose listing lines
 * fit `maxChars` together. Relevance is the number of distinct query words found
 * in the candidate's text; ties keep the original order, so the result is
 * deterministic. The result is in relevance order. `lineChars` is the size of a
 * candidate's line, without its newline.
 */
export function selectRelevantCandidates<T>(
  items: readonly T[],
  query: string,
  textOf: (item: T) => string,
  lineChars: (item: T) => number,
  limits: { maxCount: number; maxChars: number }
): RelevantCandidates<T> {
  const queryTokens = relevanceTokens(query.slice(0, RELEVANCE_QUERY_MAX_CHARS));
  const ranked = items
    .map((item, index) => {
      let score = 0;
      for (const token of relevanceTokens(textOf(item))) if (queryTokens.has(token)) score++;
      return { item, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const selected: T[] = [];
  let used = 0;
  for (const { item } of ranked) {
    if (selected.length >= limits.maxCount) break;
    const cost = lineChars(item) + 1;
    if (used + cost > limits.maxChars) continue;
    used += cost;
    selected.push(item);
  }
  return { selected, total: items.length };
}
