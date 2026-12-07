/**
 * Classification for the Slack and Linear bots: the integration's settings choose the model, the
 * provider store supplies the API key, and a per-provider client makes the call.
 */

import {
  CLASSIFICATION_OUTPUT_SCHEMAS,
  CLASSIFICATION_TOOLS,
  CLASSIFY_ERROR_STATUS,
  checkClassificationSettings,
  pinnedApiKeyUnavailableIssue,
  pinnedClassificationApiKeyId,
  type ClassificationIntegrationId,
  type ClassificationProviderId,
  type ClassifyErrorCode,
} from "@open-inspect/shared/classification";
import {
  apiKeyCredentialName,
  getModelProvider,
  withIndefiniteArticle,
  type ApiKeyFieldValue,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import {
  extractProviderAndModel,
  getValidModelOrReplacement,
  isNoopProviderEnabled,
} from "@open-inspect/shared/models";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import { IntegrationSettingsStore } from "../db/integration-settings";
import { readProviderApiKey } from "../db/provider-api-keys";
import type { SqlDatabase } from "../db/sql-database";
import { createLogger } from "../logger";
import { getProviderConnections } from "../model-providers/connection-status";
import type { Env } from "../types";
import {
  ClassificationUpstreamError,
  createClassificationClients,
  type ClassifierClient,
} from "./clients";

const logger = createLogger("classification");

export type ClassifyResult =
  | {
      ok: true;
      output: unknown;
      provider: ClassificationProviderId;
      model: string;
    }
  | {
      ok: false;
      status: 400 | 409 | 502 | 503;
      code: ClassifyErrorCode;
      error: string;
      provider?: ModelProviderId;
    };

export interface ClassifyDeps {
  db: SqlDatabase;
  env: Pick<Env, "PROVIDER_ACCOUNTS_ENCRYPTION_KEY" | "ENABLE_NOOP_PROVIDER">;
  clients?: Record<ClassificationProviderId, ClassifierClient>;
  traceId?: string;
}

const defaultClients = createClassificationClients();

function failure(
  code: ClassifyErrorCode,
  error: string,
  provider?: ModelProviderId
): Extract<ClassifyResult, { ok: false }> {
  return {
    ok: false,
    status: CLASSIFY_ERROR_STATUS[code],
    code,
    error,
    ...(provider ? { provider } : {}),
  };
}

/**
 * The credential a classification call uses: every field of the stored API key (a service account
 * has several). An API-key pin with an account in the integration's `providerSelections` uses that
 * key, and fails if it is gone. Anything else, including a subscription pin (classification cannot
 * use subscriptions), uses the provider's default key.
 */
async function resolveCredential(
  deps: ClassifyDeps,
  provider: ClassificationProviderId,
  selections: ModelProviderSelections | undefined
): Promise<{ fields: Record<string, ApiKeyFieldValue> } | Extract<ClassifyResult, { ok: false }>> {
  const definition = getModelProvider(provider);
  const name = definition?.displayName ?? provider;
  const credentialName = apiKeyCredentialName(provider);
  const pinnedKeyId = pinnedClassificationApiKeyId(provider, selections);
  const stored = await readProviderApiKey(deps.db, deps.env, provider, pinnedKeyId);
  if (!stored) {
    if (pinnedKeyId) {
      const issue = pinnedApiKeyUnavailableIssue(provider);
      return failure(issue.code, issue.message, provider);
    }
    return failure(
      "provider_not_connected",
      `Classification needs ${withIndefiniteArticle(credentialName)} for ${name}, and none is connected. Add one under Settings › Model Providers.`,
      provider
    );
  }
  // Every required field must be present; clients read the ones they need from the full set.
  const required = (definition?.apiKey?.fields ?? []).filter((field) => !field.optional);
  const complete =
    required.length > 0 &&
    required.every((field) => {
      const value = stored.fields[field.name];
      return typeof value === "string" ? value !== "" : value !== undefined;
    });
  if (!complete) {
    return failure(
      "classification_unavailable",
      `The stored ${name} ${credentialName} is unreadable.`
    );
  }
  return { fields: stored.fields };
}

async function classifyUnlogged(
  deps: ClassifyDeps,
  integration: ClassificationIntegrationId,
  prompt: string,
  log: Record<string, unknown>
): Promise<ClassifyResult> {
  let settings;
  let connections;
  try {
    [settings, connections] = await Promise.all([
      new IntegrationSettingsStore(deps.db).getGlobal(integration),
      getProviderConnections(deps.db, deps.env),
    ]);
  } catch (e) {
    log.error = e instanceof Error ? e.message : String(e);
    return failure("classification_unavailable", "Classification settings are unavailable.");
  }
  const defaults = settings?.defaults;
  // A pin whose provider has no key left reports the pin, not the missing key.
  const issue = checkClassificationSettings(defaults, connections, {
    noopEnabled: isNoopProviderEnabled(deps.env),
  });
  if (issue) return failure(issue.code, issue.message, issue.provider);

  // The rule passed, so the model resolves to a catalog model of a classification provider.
  const model = getValidModelOrReplacement(defaults!.classificationModel)!;
  const provider = extractProviderAndModel(model).provider as ClassificationProviderId;
  log.provider = provider;
  log.model = model;

  let key;
  try {
    key = await resolveCredential(deps, provider, defaults?.providerSelections);
  } catch (e) {
    // Only the error type: credential errors must not echo anything about the key.
    log.error_type = e instanceof Error ? e.name : typeof e;
    return failure("classification_unavailable", "The provider credential could not be read.");
  }
  if ("ok" in key) return key;

  const tool = CLASSIFICATION_TOOLS[integration];
  let raw: unknown;
  try {
    raw = await (deps.clients ?? defaultClients)[provider]({
      integration,
      model: extractProviderAndModel(model).model,
      credential: { fields: key.fields },
      prompt,
      tool,
    });
  } catch (e) {
    if (e instanceof ClassificationUpstreamError) {
      log.upstream_status = e.upstreamStatus;
      log.error_type = e.kind;
      const name = getModelProvider(provider)?.displayName ?? provider;
      const credentialName = apiKeyCredentialName(provider);
      if (e.upstreamStatus === 404 || e.kind === "model_unavailable") {
        // The provider does not know the model, or the key has no access to it: retrying never
        // helps, so an admin must pick another model. Fixed text; the body is never read.
        return failure(
          "classification_model_unavailable",
          `${name} has no model "${model}" for this ${credentialName} (HTTP ${e.upstreamStatus ?? 404}). Choose another classification model in the integration's settings, or use a key with access to it.`,
          provider
        );
      }
      if (e.upstreamStatus === 401 || e.upstreamStatus === 403) {
        // A revoked or invalid key is for an admin to fix, so it is a configuration error.
        return failure(
          "provider_auth_failed",
          `${name} rejected the ${credentialName} (HTTP ${e.upstreamStatus}). Replace it under Settings › Model Providers, or choose another key in this integration's Authentication settings.`,
          provider
        );
      }
      return failure("classification_failed", `Classification failed: ${e.message}`, provider);
    }
    throw e;
  }
  const output = CLASSIFICATION_OUTPUT_SCHEMAS[integration].safeParse(raw);
  if (!output.success) {
    log.error_type = "malformed_tool_output";
    return failure(
      "classification_failed",
      "Classification failed: the model returned malformed output.",
      provider
    );
  }
  return { ok: true, output: output.data, provider, model };
}

/** Classify one prompt for an integration. Never logs the prompt or the key. */
export async function classifyForIntegration(
  deps: ClassifyDeps,
  integration: ClassificationIntegrationId,
  prompt: string
): Promise<ClassifyResult> {
  const startedAt = Date.now();
  const log: Record<string, unknown> = {};
  const result = await classifyUnlogged(deps, integration, prompt, log);
  const fields = {
    event: "classification.request",
    integration,
    outcome: result.ok ? "success" : result.code,
    duration_ms: Date.now() - startedAt,
    trace_id: deps.traceId,
    ...log,
  };
  if (result.ok || result.status === 409) logger.info("classification.request", fields);
  else logger.warn("classification.request", fields);
  return result;
}
