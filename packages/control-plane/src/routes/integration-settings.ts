/**
 * Integration-settings routes and handlers.
 */

import {
  DEFAULT_MAX_CONCURRENT_CHILD_SESSIONS,
  DEFAULT_MAX_TOTAL_CHILD_SESSIONS,
  DEFAULT_LINEAR_UNBOUND_CHANNELS,
  type EnvironmentSettingsIntegrationId,
  type IntegrationConfigurationStatus,
  type IntegrationId,
} from "@open-inspect/shared/types/integrations";
import { getValidHarnessOrDefault } from "@open-inspect/shared/harnesses";
import {
  checkClassificationSettings,
  isClassificationIntegrationId,
  isClassificationProvider,
  pinnedApiKeyUnavailableIssue,
  pinnedClassificationApiKeyId,
  type ClassificationConfigurationIssue,
  type ClassificationIntegrationId,
} from "@open-inspect/shared/classification";
import {
  getModelProviderId,
  getValidModelOrReplacement,
  isNoopProviderEnabled,
} from "@open-inspect/shared/models";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import { apiKeyExists } from "../db/provider-api-keys";
import {
  IntegrationSettingsStore,
  IntegrationSettingsValidationError,
  type IntegrationSettingsWriteOptions,
  isValidIntegrationId,
  supportsEnvironmentSettings,
} from "../db/integration-settings";
import { Hono } from "hono";
import { EnvironmentStore } from "../db/environments";
import type { Env } from "../types";
import type { SqlDatabase } from "../db/sql-database";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { repositoryParams } from "./repository-params";
import {
  type RequestContext,
  GITHUB_USER_OR_SERVICE_ROUTE,
  json,
  error,
  requirePermission,
  requireAll,
  permissionRequirement,
  environmentRequirement,
} from "./shared";
import { parseJsonBody } from "./body";
import { getProviderConnections } from "../model-providers/connection-status";

const logger = createLogger("router:integration-settings");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractSettings(body: unknown): Record<string, unknown> | Response {
  if (!isRecord(body) || !isRecord(body.settings)) {
    return error("Request body must include settings object", 400);
  }
  return body.settings;
}

/**
 * Live state a settings write is checked against. Only the integrations that choose a model for
 * their sessions need the connected providers, so the others skip the lookup.
 */
async function writeOptions(
  id: IntegrationId,
  env: Env,
  db: SqlDatabase
): Promise<IntegrationSettingsWriteOptions> {
  if (id !== "github" && id !== "linear" && id !== "slack") return {};
  return {
    providerConnections: await getProviderConnections(db, env),
    requireClassificationModel: isClassificationIntegrationId(id),
    noopProviderEnabled: isNoopProviderEnabled(env),
  };
}

/**
 * Whether the deployment runs the integration's bot. The Cloudflare deploy binds SLACK_BOT /
 * LINEAR_BOT only when that bot is enabled; the per-bot service secrets are always set, so they
 * say nothing. Without a binding (a first deploy with service bindings off, or the Node host)
 * this reports false, which only hides the "not configured" state.
 */
function isBotDeployed(id: ClassificationIntegrationId, env: Env): boolean {
  return Boolean(id === "slack" ? env.SLACK_BOT : env.LINEAR_BOT);
}

type ClassificationStatusSettings = {
  classificationModel?: string;
  providerSelections?: ModelProviderSelections;
};

/**
 * Configuration status of an integration whose bot classifies targets, from its stored settings
 * and the live provider connections. Undefined when the connections cannot be read, so a settings
 * read never fails because of it.
 */
async function configurationStatus(
  id: ClassificationIntegrationId,
  defaults: ClassificationStatusSettings | undefined,
  env: Env,
  ctx: RequestContext
): Promise<IntegrationConfigurationStatus | undefined> {
  let issue: ClassificationConfigurationIssue | null;
  try {
    // Same order as the classify route: a pin whose provider has no key left reports the pin.
    issue = checkClassificationSettings(defaults, await getProviderConnections(ctx.db, env), {
      noopEnabled: isNoopProviderEnabled(env),
    });
    // A pinned API key that is gone while others remain refuses classification too.
    const model = getValidModelOrReplacement(defaults?.classificationModel);
    const provider = model ? getModelProviderId(model) : undefined;
    const pinnedKeyId =
      !issue && isClassificationProvider(provider)
        ? pinnedClassificationApiKeyId(provider, defaults?.providerSelections)
        : undefined;
    if (pinnedKeyId && !(await apiKeyExists(ctx.db, provider!, pinnedKeyId))) {
      issue = pinnedApiKeyUnavailableIssue(provider!);
    }
  } catch (e) {
    logger.warn("integration_settings.status_unavailable", {
      integration_id: id,
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return undefined;
  }
  return { configured: !issue, botDeployed: isBotDeployed(id, env), issues: issue ? [issue] : [] };
}

function validationErrorResponse(e: IntegrationSettingsValidationError): Response {
  return e.code ? json({ error: e.message, code: e.code }, 400) : error(e.message, 400);
}

function integrationId(id: string): IntegrationId | null {
  return isValidIntegrationId(id) ? id : null;
}

/**
 * Common validation for the environment-level settings handlers: a known
 * integration that supports the environment level (design §13.5), an
 * environment id, and — because the settings table is an owned child of
 * `environments` — an environment that actually exists.
 */
async function environmentSettingsParams(
  db: SqlDatabase,
  params: { id: string; environmentId: string }
): Promise<
  | {
      integrationId: EnvironmentSettingsIntegrationId;
      environmentId: string;
      store: IntegrationSettingsStore;
    }
  | Response
> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);
  if (!supportsEnvironmentSettings(id)) {
    return error(`Integration ${id} does not support environment-level settings`, 400);
  }

  const { environmentId } = params;

  const environmentStore = new EnvironmentStore(db);
  if (!(await environmentStore.getById(environmentId))) {
    return error("Environment not found", 404);
  }

  return { integrationId: id, environmentId, store: new IntegrationSettingsStore(db) };
}

async function handleGetIntegrationSettings(
  _request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const store = new IntegrationSettingsStore(ctx.db);
  const settings = await store.getGlobal(id);
  if (!isClassificationIntegrationId(id)) return json({ integrationId: id, settings });
  const defaults = settings?.defaults as ClassificationStatusSettings | undefined;
  const status = await configurationStatus(id, defaults, env, ctx);
  return json({ integrationId: id, settings, ...(status ? { status } : {}) });
}

async function handleSetIntegrationSettings(
  request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const body = await parseJsonBody(request);
  if (body instanceof Response) return body;
  const settings = extractSettings(body);
  if (settings instanceof Response) return settings;

  const store = new IntegrationSettingsStore(ctx.db);

  try {
    await store.setGlobal(id, settings, await writeOptions(id, env, ctx.db));

    logger.info("integration_settings.updated", {
      event: "integration_settings.updated",
      integration_id: id,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "updated", integrationId: id });
  } catch (e) {
    if (e instanceof IntegrationSettingsValidationError) return validationErrorResponse(e);
    logger.error("Failed to update integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleDeleteIntegrationSettings(
  _request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const store = new IntegrationSettingsStore(ctx.db);

  try {
    await store.deleteGlobal(id);

    logger.info("integration_settings.deleted", {
      event: "integration_settings.deleted",
      integration_id: id,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "deleted", integrationId: id });
  } catch (e) {
    logger.error("Failed to delete integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleListRepoSettings(
  _request: Request,
  env: Env,
  params: { id: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const store = new IntegrationSettingsStore(ctx.db);
  const repos = await store.listRepoSettings(id);
  return json({ integrationId: id, repos });
}

async function handleGetRepoSettings(
  _request: Request,
  env: Env,
  params: { id: string; owner: string; name: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const repository = repositoryParams(params);
  if (repository instanceof Response) return repository;
  const { owner, name } = repository;

  const repo = `${owner}/${name}`;

  const store = new IntegrationSettingsStore(ctx.db);
  const settings = await store.getRepoSettings(id, repo);
  return json({ integrationId: id, repo, settings });
}

async function handleSetRepoSettings(
  request: Request,
  env: Env,
  params: { id: string; owner: string; name: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const repository = repositoryParams(params);
  if (repository instanceof Response) return repository;
  const { owner, name } = repository;

  const body = await parseJsonBody(request);
  if (body instanceof Response) return body;
  const settings = extractSettings(body);
  if (settings instanceof Response) return settings;

  const store = new IntegrationSettingsStore(ctx.db);
  const repo = `${owner}/${name}`;

  try {
    await store.setRepoSettings(id, repo, settings, await writeOptions(id, env, ctx.db));

    logger.info("integration_repo_settings.updated", {
      event: "integration_repo_settings.updated",
      integration_id: id,
      repo,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "updated", integrationId: id, repo });
  } catch (e) {
    if (e instanceof IntegrationSettingsValidationError) return validationErrorResponse(e);
    logger.error("Failed to update repo integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleDeleteRepoSettings(
  _request: Request,
  env: Env,
  params: { id: string; owner: string; name: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const repository = repositoryParams(params);
  if (repository instanceof Response) return repository;
  const { owner, name } = repository;

  const store = new IntegrationSettingsStore(ctx.db);
  const repo = `${owner}/${name}`;

  try {
    await store.deleteRepoSettings(id, repo);

    logger.info("integration_repo_settings.deleted", {
      event: "integration_repo_settings.deleted",
      integration_id: id,
      repo,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "deleted", integrationId: id, repo });
  } catch (e) {
    logger.error("Failed to delete repo integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleGetEnvironmentSettings(
  _request: Request,
  env: Env,
  params: { id: string; environmentId: string },
  ctx: RequestContext
): Promise<Response> {
  const settingsParams = await environmentSettingsParams(ctx.db, params);
  if (settingsParams instanceof Response) return settingsParams;
  const { integrationId, environmentId, store } = settingsParams;

  const settings = await store.getEnvironmentSettings(integrationId, environmentId);
  return json({ integrationId, environmentId, settings });
}

async function handleSetEnvironmentSettings(
  request: Request,
  env: Env,
  params: { id: string; environmentId: string },
  ctx: RequestContext
): Promise<Response> {
  const settingsParams = await environmentSettingsParams(ctx.db, params);
  if (settingsParams instanceof Response) return settingsParams;
  const { integrationId, environmentId, store } = settingsParams;

  const body = await parseJsonBody(request);
  if (body instanceof Response) return body;
  const settings = extractSettings(body);
  if (settings instanceof Response) return settings;

  try {
    await store.setEnvironmentSettings(integrationId, environmentId, settings);

    logger.info("integration_environment_settings.updated", {
      event: "integration_environment_settings.updated",
      integration_id: integrationId,
      environment_id: environmentId,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "updated", integrationId, environmentId });
  } catch (e) {
    if (e instanceof IntegrationSettingsValidationError) return validationErrorResponse(e);
    logger.error("Failed to update environment integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleDeleteEnvironmentSettings(
  _request: Request,
  env: Env,
  params: { id: string; environmentId: string },
  ctx: RequestContext
): Promise<Response> {
  const settingsParams = await environmentSettingsParams(ctx.db, params);
  if (settingsParams instanceof Response) return settingsParams;
  const { integrationId, environmentId, store } = settingsParams;

  try {
    await store.deleteEnvironmentSettings(integrationId, environmentId);

    logger.info("integration_environment_settings.deleted", {
      event: "integration_environment_settings.deleted",
      integration_id: integrationId,
      environment_id: environmentId,
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });

    return json({ status: "deleted", integrationId, environmentId });
  } catch (e) {
    logger.error("Failed to delete environment integration settings", {
      error: e instanceof Error ? e.message : String(e),
      request_id: ctx.request_id,
      trace_id: ctx.trace_id,
    });
    return error("Integration settings storage unavailable", 503);
  }
}

async function handleGetResolvedConfig(
  _request: Request,
  env: Env,
  params: { id: string; owner: string; name: string },
  ctx: RequestContext
): Promise<Response> {
  const id = integrationId(params.id);
  if (!id) return error(`Unknown integration: ${params.id}`, 404);

  const repository = repositoryParams(params);
  if (repository instanceof Response) return repository;
  const { owner, name } = repository;

  const store = new IntegrationSettingsStore(ctx.db);
  const repo = `${owner}/${name}`;

  // Resolve inside each branch so `id` is narrowed and `settings` is typed per integration.
  if (id === "github") {
    const { enabledRepos, settings: githubSettings } = await store.getResolvedConfig(id, repo);
    const harness = getValidHarnessOrDefault(githubSettings.harness);

    return json({
      integrationId: id,
      repo,
      config: {
        model: githubSettings.model ?? null,
        harness,
        reasoningEffort: githubSettings.reasoningEffort ?? null,
        // Applied by session creation for github-bot sessions; returned for display.
        providerSelections: githubSettings.providerSelections ?? null,
        autoReviewOnOpen: githubSettings.autoReviewOnOpen ?? true,
        enabledRepos,
        allowedTriggerUsers: githubSettings.allowedTriggerUsers ?? null,
        additionalTriggerUsers: githubSettings.additionalTriggerUsers ?? [],
        codeReviewInstructions: githubSettings.codeReviewInstructions ?? null,
        commentActionInstructions: githubSettings.commentActionInstructions ?? null,
      },
    });
  }

  if (id === "linear") {
    const { enabledRepos, settings: linearSettings } = await store.getResolvedConfig(id, repo);
    const harness = getValidHarnessOrDefault(linearSettings.harness);

    return json({
      integrationId: id,
      repo,
      config: {
        harness,
        model: linearSettings.model ?? null,
        reasoningEffort: linearSettings.reasoningEffort ?? null,
        // Applied by session creation for linear-bot sessions; returned for display.
        providerSelections: linearSettings.providerSelections ?? null,
        allowUserPreferenceOverride: linearSettings.allowUserPreferenceOverride ?? true,
        allowLabelModelOverride: linearSettings.allowLabelModelOverride ?? true,
        emitToolProgressActivities: linearSettings.emitToolProgressActivities ?? true,
        issueSessionInstructions: linearSettings.issueSessionInstructions ?? null,
        unboundChannels: linearSettings.unboundChannels ?? DEFAULT_LINEAR_UNBOUND_CHANNELS,
        enabledRepos,
      },
    });
  }

  if (id === "code-server") {
    const { enabledRepos, settings: codeServerSettings } = await store.getResolvedConfig(id, repo);
    return json({
      integrationId: id,
      repo,
      config: {
        enabled: codeServerSettings.enabled ?? false,
        enabledRepos,
      },
    });
  }

  if (id === "vnc") {
    const { enabledRepos, settings: vncSettings } = await store.getResolvedConfig(id, repo);
    return json({
      integrationId: id,
      repo,
      config: {
        enabled: vncSettings.enabled ?? false,
        enabledRepos,
      },
    });
  }

  if (id === "sandbox") {
    const { enabledRepos, settings: sandboxSettings } = await store.getResolvedConfig(id, repo);
    return json({
      integrationId: id,
      repo,
      config: {
        tunnelPorts: sandboxSettings.tunnelPorts ?? [],
        terminalEnabled: sandboxSettings.terminalEnabled ?? false,
        maxConcurrentChildSessions:
          sandboxSettings.maxConcurrentChildSessions ?? DEFAULT_MAX_CONCURRENT_CHILD_SESSIONS,
        maxTotalChildSessions:
          sandboxSettings.maxTotalChildSessions ?? DEFAULT_MAX_TOTAL_CHILD_SESSIONS,
        // null → use the provider's default reservation (no override configured).
        cpuCores: sandboxSettings.cpuCores ?? null,
        memoryMib: sandboxSettings.memoryMib ?? null,
        cpuLimitCores: sandboxSettings.cpuLimitCores ?? null,
        memoryLimitMib: sandboxSettings.memoryLimitMib ?? null,
        sandboxTimeoutMs: sandboxSettings.sandboxTimeoutMs ?? null,
        finalSnapshotBufferMs: sandboxSettings.finalSnapshotBufferMs ?? null,
        enabledRepos,
      },
    });
  }

  return error(`Unsupported integration: ${id}`, 400);
}

const INTEGRATIONS_READ = admit({
  ...GITHUB_USER_OR_SERVICE_ROUTE,
  authorization: requirePermission("integrations.read"),
});
const INTEGRATIONS_MANAGE = admit({
  ...GITHUB_USER_OR_SERVICE_ROUTE,
  authorization: requirePermission("integrations.manage"),
});
const REPO_SETTINGS_MANAGE = admit({
  ...GITHUB_USER_OR_SERVICE_ROUTE,
  authorization: requirePermission("repositories.settings.manage"),
});
const ENVIRONMENT_SETTINGS_MANAGE = admit({
  ...GITHUB_USER_OR_SERVICE_ROUTE,
  authorization: requireAll(
    permissionRequirement("environments.settings.manage"),
    environmentRequirement("manage", "environmentId")
  ),
});

export const integrationSettingsRoutes = new Hono<ControlPlaneHonoEnv>();

// Integration settings — global
integrationSettingsRoutes.get(
  "/integration-settings/:id",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: requirePermission("integrations.read", {
      actorlessGrants: [
        { service: "slack-bot", pathParams: { id: "slack" } },
        { service: "linear-bot", pathParams: { id: "linear" } },
      ],
    }),
  }),
  (c) => dispatch(c, handleGetIntegrationSettings)
);
integrationSettingsRoutes.put("/integration-settings/:id", INTEGRATIONS_MANAGE, (c) =>
  dispatch(c, handleSetIntegrationSettings)
);
integrationSettingsRoutes.delete("/integration-settings/:id", INTEGRATIONS_MANAGE, (c) =>
  dispatch(c, handleDeleteIntegrationSettings)
);
// Integration settings — per-repo
integrationSettingsRoutes.get("/integration-settings/:id/repos", INTEGRATIONS_READ, (c) =>
  dispatch(c, handleListRepoSettings)
);
integrationSettingsRoutes.get(
  "/integration-settings/:id/repos/:owner/:name",
  INTEGRATIONS_READ,
  (c) => dispatch(c, handleGetRepoSettings)
);
integrationSettingsRoutes.put(
  "/integration-settings/:id/repos/:owner/:name",
  REPO_SETTINGS_MANAGE,
  (c) => dispatch(c, handleSetRepoSettings)
);
integrationSettingsRoutes.delete(
  "/integration-settings/:id/repos/:owner/:name",
  REPO_SETTINGS_MANAGE,
  (c) => dispatch(c, handleDeleteRepoSettings)
);
// Integration settings — per-environment (design §13.5; sandbox and
// code-server, and VNC only)
integrationSettingsRoutes.get(
  "/integration-settings/:id/environments/:environmentId",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: requireAll(
      permissionRequirement("integrations.read"),
      environmentRequirement("read", "environmentId")
    ),
  }),
  (c) => dispatch(c, handleGetEnvironmentSettings)
);
integrationSettingsRoutes.put(
  "/integration-settings/:id/environments/:environmentId",
  ENVIRONMENT_SETTINGS_MANAGE,
  (c) => dispatch(c, handleSetEnvironmentSettings)
);
integrationSettingsRoutes.delete(
  "/integration-settings/:id/environments/:environmentId",
  ENVIRONMENT_SETTINGS_MANAGE,
  (c) => dispatch(c, handleDeleteEnvironmentSettings)
);
// Resolved config — used by bots at runtime
integrationSettingsRoutes.get(
  "/integration-settings/:id/resolved/:owner/:name",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: requirePermission("integrations.read", {
      actorlessGrants: [
        { service: "github-bot", pathParams: { id: "github" } },
        { service: "linear-bot", pathParams: { id: "linear" } },
      ],
    }),
  }),
  (c) => dispatch(c, handleGetResolvedConfig)
);
