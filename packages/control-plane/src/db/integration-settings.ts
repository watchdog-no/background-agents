import { DEFAULT_MENTIONS_POLICY } from "@open-inspect/shared/slack";
import { parseRepositoryFullName } from "@open-inspect/shared/types/repositories";
import { isEnvironmentId } from "@open-inspect/shared/types/environments";
import { type z } from "zod";
import {
  ENVIRONMENT_SETTINGS_INTEGRATION_IDS,
  INTEGRATION_DEFINITIONS,
  MAX_SESSION_INSTRUCTIONS_LENGTH,
  MAX_SLACK_ROUTING_RULES,
  MAX_SLACK_ROUTING_KEYWORD_LENGTH,
  getIntegrationGlobalSettingsSchema,
  getIntegrationRepoSettingsSchema,
  normalizeRoutingRules,
  slackRoutingRuleSchema,
  type EnvironmentSettingsIntegrationId,
  type IntegrationId,
  type IntegrationSettingsMap,
  type GitHubAutofixSettings,
  type GitHubBotSettings,
  type LinearBotSettings,
  type CodeServerSettings,
  type VncSettings,
  type SlackGlobalSettings,
  type SlackMentionsPolicy,
  type SlackRoutingRule,
} from "@open-inspect/shared/types/integrations";
import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  DEFAULT_HARNESS,
  getHarnessCapabilities,
  getHarnessLabel,
  HARNESS_IDS,
  isValidHarnessReasoningEffort,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  getValidModelOrReplacement,
  isValidModel,
  normalizeModelId,
} from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  checkClassificationModel,
  isClassificationIntegrationId,
  type ClassificationIntegrationId,
} from "@open-inspect/shared/classification";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import { normalizeSandboxSettings } from "../sandbox/settings";
import {
  assertProviderSelectionsFitHarness,
  parseAndValidateProviderSelections,
  ProviderSelectionError,
} from "../model-provider-accounts/provider-selections";
import { ProviderAccountSelectionPolicyError } from "../model-provider-accounts/selection-policy";
import type { SqlDatabase } from "./sql-database";

type SettingsLevel = "global" | "repo";
type IntegrationSettingsAtLevel<
  K extends keyof IntegrationSettingsMap,
  L extends SettingsLevel,
> = L extends "global"
  ? NonNullable<IntegrationSettingsMap[K]["global"]["defaults"]>
  : IntegrationSettingsMap[K]["repo"];

const SLACK_MENTIONS_POLICIES = ["allow", "escape", "strip"] as const;

/** Codes of settings rejections a client should recognize. */
export type IntegrationSettingsValidationCode =
  "provider_not_connected" | "classification_model_required" | "classification_model_unsupported";

export class IntegrationSettingsValidationError extends Error {
  constructor(
    message: string,
    readonly code?: IntegrationSettingsValidationCode
  ) {
    super(message);
    this.name = "IntegrationSettingsValidationError";
  }
}

/** Live deployment state a settings write is checked against; omitted checks are skipped. */
export interface IntegrationSettingsWriteOptions {
  /** A newly saved default model's provider must be reachable through these by its harness. */
  providerConnections?: readonly ProviderConnection[];
  /**
   * Refuse global Slack or Linear settings without a `classificationModel`, as the settings API
   * does. Stored rows without one still read; they report not configured.
   */
  requireClassificationModel?: boolean;
  /** Whether the noop test provider is enabled; when false a noop classification model is refused. */
  noopProviderEnabled?: boolean;
}

/** Settings fields that choose how an integration's sessions run. */
interface AgentSelectionSettings {
  model?: string;
  harness?: HarnessId;
  providerSelections?: ModelProviderSelections;
}

/** Settings field that chooses the model a bot classifies launch targets with. */
interface ClassificationSettings {
  classificationModel?: string;
}

const AGENT_SELECTION_INTEGRATIONS = new Set<string>(["github", "linear", "slack"]);

const VALID_INTEGRATION_IDS = new Set<string>(INTEGRATION_DEFINITIONS.map((d) => d.id));

export function isValidIntegrationId(id: string): id is IntegrationId {
  return VALID_INTEGRATION_IDS.has(id);
}

const ENVIRONMENT_SETTINGS_INTEGRATIONS = new Set<string>(ENVIRONMENT_SETTINGS_INTEGRATION_IDS);

function parseSettings<TSchema extends z.ZodType<object>>(
  schema: TSchema,
  value: unknown,
  description: string
): z.output<TSchema> {
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    const detail =
      issue?.code === "invalid_type" && issue.path.length > 0
        ? `${issue.path.join(".")} must be ${issue.expected === "array" ? "an" : "a"} ${issue.expected}`
        : (issue?.message ?? "invalid shape");
    throw new IntegrationSettingsValidationError(`${description} are invalid: ${detail}`);
  }
  return result.data;
}

function parseStoredSettings<TSchema extends z.ZodType<object>>(
  schema: TSchema,
  raw: string,
  description: string
): z.output<TSchema> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new IntegrationSettingsValidationError(`${description} are invalid: malformed JSON`);
  }
  return parseSettings(schema, parsed, description);
}

/** Whether an integration accepts environment-level setting overrides (design §13.5). */
export function supportsEnvironmentSettings(
  id: keyof IntegrationSettingsMap
): id is EnvironmentSettingsIntegrationId {
  return ENVIRONMENT_SETTINGS_INTEGRATIONS.has(id);
}

export class IntegrationSettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async getGlobal<K extends keyof IntegrationSettingsMap>(
    integrationId: K
  ): Promise<IntegrationSettingsMap[K]["global"] | null> {
    const row = await this.db
      .prepare("SELECT settings FROM integration_settings WHERE integration_id = ?")
      .bind(integrationId)
      .first<{ settings: string }>();

    if (!row) return null;
    const settings = parseStoredSettings(
      getIntegrationGlobalSettingsSchema(integrationId),
      row.settings,
      "Stored global integration settings"
    );
    return this.normalizeStoredGlobalSettings(integrationId, settings);
  }

  async setGlobal<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    settings: IntegrationSettingsMap[K]["global"],
    options: IntegrationSettingsWriteOptions = {}
  ): Promise<void> {
    settings = parseSettings(
      getIntegrationGlobalSettingsSchema(integrationId),
      settings,
      "Global integration settings"
    );

    if (settings.enabledRepos !== undefined && settings.enabledRepos !== null) {
      if (
        !Array.isArray(settings.enabledRepos) ||
        !settings.enabledRepos.every((r) => typeof r === "string")
      ) {
        throw new IntegrationSettingsValidationError("enabledRepos must be an array of strings");
      }
      settings = {
        ...settings,
        enabledRepos: settings.enabledRepos.map((r) => r.toLowerCase()),
      };
    }

    if (settings.defaults) {
      settings = {
        ...settings,
        defaults: this.validateAndNormalizeSettings(integrationId, settings.defaults, "global"),
      };
      await this.validateAgentConnections(
        integrationId,
        settings.defaults as AgentSelectionSettings,
        () => this.getGlobal(integrationId).then((stored) => stored?.defaults),
        "global",
        options
      );
    }

    if (
      isClassificationIntegrationId(integrationId) &&
      (settings.defaults || options.requireClassificationModel)
    ) {
      settings = {
        ...settings,
        defaults: await this.validateClassificationModel(
          integrationId,
          (settings.defaults ?? {}) as ClassificationSettings,
          options
        ),
      };
    }

    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO integration_settings (integration_id, settings, created_at, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(integration_id) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`
      )
      .bind(integrationId, JSON.stringify(settings), now, now)
      .run();
  }

  async deleteGlobal<K extends keyof IntegrationSettingsMap>(integrationId: K): Promise<void> {
    await this.db
      .prepare("DELETE FROM integration_settings WHERE integration_id = ?")
      .bind(integrationId)
      .run();
  }

  async getRepoSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    repo: string
  ): Promise<IntegrationSettingsMap[K]["repo"] | null> {
    const row = await this.db
      .prepare(
        "SELECT settings FROM integration_repo_settings WHERE integration_id = ? AND repo = ?"
      )
      .bind(integrationId, repo.toLowerCase())
      .first<{ settings: string }>();

    if (!row) return null;
    const settings = parseStoredSettings(
      getIntegrationRepoSettingsSchema(integrationId),
      row.settings,
      "Stored repo integration settings"
    );
    return this.normalizeStoredRepoSettings(integrationId, settings);
  }

  async setRepoSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    repo: string,
    settings: IntegrationSettingsMap[K]["repo"],
    options: IntegrationSettingsWriteOptions = {}
  ): Promise<void> {
    const structurallyValid = parseSettings(
      getIntegrationRepoSettingsSchema(integrationId),
      settings,
      "Repo integration settings"
    );
    const normalized = this.validateAndNormalizeSettings(integrationId, structurallyValid, "repo");
    await this.validateAgentConnections(
      integrationId,
      normalized as AgentSelectionSettings,
      () => this.getRepoSettings(integrationId, repo),
      "repo",
      options
    );

    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO integration_repo_settings (integration_id, repo, settings, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(integration_id, repo) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`
      )
      .bind(integrationId, repo.toLowerCase(), JSON.stringify(normalized), now, now)
      .run();
  }

  async deleteRepoSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    repo: string
  ): Promise<void> {
    await this.db
      .prepare("DELETE FROM integration_repo_settings WHERE integration_id = ? AND repo = ?")
      .bind(integrationId, repo.toLowerCase())
      .run();
  }

  async listRepoSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K
  ): Promise<Array<{ repo: string; settings: IntegrationSettingsMap[K]["repo"] }>> {
    const { results } = await this.db
      .prepare("SELECT repo, settings FROM integration_repo_settings WHERE integration_id = ?")
      .bind(integrationId)
      .all<{ repo: string; settings: string }>();

    return results.map((row) => ({
      repo: row.repo,
      settings: this.normalizeStoredRepoSettings(
        integrationId,
        parseStoredSettings(
          getIntegrationRepoSettingsSchema(integrationId),
          row.settings,
          "Stored repo integration settings"
        )
      ),
    }));
  }

  /**
   * Environment-level overrides (design §13.5) — the top layer of the
   * resolution chain, in the integration's override (repo) shape. Only the
   * session-scoped integrations accept this level; see
   * {@link supportsEnvironmentSettings}.
   */
  async getEnvironmentSettings<K extends EnvironmentSettingsIntegrationId>(
    integrationId: K,
    environmentId: string
  ): Promise<IntegrationSettingsMap[K]["repo"] | null> {
    const row = await this.db
      .prepare(
        "SELECT settings FROM integration_environment_settings WHERE integration_id = ? AND environment_id = ?"
      )
      .bind(integrationId, environmentId)
      .first<{ settings: string }>();

    if (!row) return null;
    const settings = parseStoredSettings(
      getIntegrationRepoSettingsSchema(integrationId),
      row.settings,
      "Stored environment integration settings"
    );
    return this.normalizeStoredRepoSettings(integrationId, settings);
  }

  async setEnvironmentSettings<K extends EnvironmentSettingsIntegrationId>(
    integrationId: K,
    environmentId: string,
    settings: IntegrationSettingsMap[K]["repo"]
  ): Promise<void> {
    const structurallyValid = parseSettings(
      getIntegrationRepoSettingsSchema(integrationId),
      settings,
      "Environment integration settings"
    );
    const normalized = this.validateAndNormalizeSettings(integrationId, structurallyValid, "repo");

    const now = Date.now();
    await this.db
      .prepare(
        `INSERT INTO integration_environment_settings (integration_id, environment_id, settings, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(integration_id, environment_id) DO UPDATE SET
           settings = excluded.settings,
           updated_at = excluded.updated_at`
      )
      .bind(integrationId, environmentId, JSON.stringify(normalized), now, now)
      .run();
  }

  async deleteEnvironmentSettings<K extends EnvironmentSettingsIntegrationId>(
    integrationId: K,
    environmentId: string
  ): Promise<void> {
    await this.db
      .prepare(
        "DELETE FROM integration_environment_settings WHERE integration_id = ? AND environment_id = ?"
      )
      .bind(integrationId, environmentId)
      .run();
  }

  async getResolvedConfig<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    repo: string,
    environmentId?: string | null
  ): Promise<
    ResolvedIntegrationConfig<NonNullable<IntegrationSettingsMap[K]["global"]["defaults"]>>
  > {
    const [globalSettings, repoSettings, environmentSettings] = await Promise.all([
      this.getGlobal(integrationId),
      this.getRepoSettings(integrationId, repo),
      environmentId && supportsEnvironmentSettings(integrationId)
        ? this.getEnvironmentSettings(integrationId, environmentId)
        : null,
    ]);

    // undefined → null (all repos), [] → [] (disabled), [...] → [...] (allowlist)
    const enabledRepos =
      globalSettings?.enabledRepos !== undefined ? globalSettings.enabledRepos : null;

    const defaults = globalSettings?.defaults ?? {};

    // Generic merge, later layers win, undefined keys don't clobber:
    // global defaults → repo overrides → environment overrides (design §13.5).
    const settings: Record<string, unknown> = { ...defaults };
    for (const overrides of [repoSettings ?? {}, environmentSettings ?? {}]) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) {
          settings[key] =
            integrationId === "github" &&
            key === "autofix" &&
            typeof settings[key] === "object" &&
            settings[key] !== null &&
            !Array.isArray(settings[key]) &&
            typeof value === "object" &&
            value !== null &&
            !Array.isArray(value)
              ? { ...(settings[key] as Record<string, unknown>), ...value }
              : value;
        }
      }
    }

    const resolvedSettings =
      integrationId === "sandbox"
        ? normalizeSandboxSettings(settings, { invalid: "omit" })
        : settings;

    return { enabledRepos, settings: resolvedSettings } as ResolvedIntegrationConfig<
      NonNullable<IntegrationSettingsMap[K]["global"]["defaults"]>
    >;
  }

  private normalizeStoredGlobalSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    settings: IntegrationSettingsMap[K]["global"]
  ): IntegrationSettingsMap[K]["global"] {
    if (integrationId !== "sandbox" || !settings.defaults) return settings;
    return {
      ...settings,
      defaults: normalizeSandboxSettings(settings.defaults, { invalid: "omit" }),
    } as IntegrationSettingsMap[K]["global"];
  }

  private normalizeStoredRepoSettings<K extends keyof IntegrationSettingsMap>(
    integrationId: K,
    settings: IntegrationSettingsMap[K]["repo"]
  ): IntegrationSettingsMap[K]["repo"] {
    if (integrationId !== "sandbox") return settings;
    return normalizeSandboxSettings(settings, {
      invalid: "omit",
      partial: true,
    }) as IntegrationSettingsMap[K]["repo"];
  }

  private validateAndNormalizeSettings<
    K extends keyof IntegrationSettingsMap,
    L extends SettingsLevel,
  >(
    integrationId: K,
    settings: IntegrationSettingsAtLevel<K, L>,
    level: L
  ): IntegrationSettingsAtLevel<K, L> {
    if (integrationId === "github") {
      return this.validateAndNormalizeGitHubSettings(
        settings as GitHubBotSettings,
        level
      ) as IntegrationSettingsAtLevel<K, L>;
    }

    if (integrationId === "linear") {
      this.validateLinearSettings(settings as LinearBotSettings, level);
    }

    if (integrationId === "code-server") {
      this.validateCodeServerSettings(settings as CodeServerSettings);
    }

    if (integrationId === "vnc") {
      this.validateVncSettings(settings as VncSettings);
    }

    if (integrationId === "sandbox") {
      return normalizeSandboxSettings(settings, {
        invalid: "throw",
        createError: (message) => new IntegrationSettingsValidationError(message),
        partial: level !== "global",
      }) as IntegrationSettingsAtLevel<K, L>;
    }

    if (integrationId === "slack") {
      return this.validateSlackSettings(
        settings as SlackGlobalSettings,
        level
      ) as IntegrationSettingsAtLevel<K, L>;
    }

    return settings;
  }

  /**
   * The checks that need live deployment state: a default model's provider must be connected,
   * and pinned provider connections must exist, be usable, and fit the harness the settings run
   * on (saved at this level, else the stored global harness for a repo, else the built-in one). Only values that differ from what is
   * stored at this level are checked, so editing other settings never fails because a provider
   * was disconnected since; sessions refuse such a model or pin when they launch.
   */
  private async validateAgentConnections(
    integrationId: keyof IntegrationSettingsMap,
    next: AgentSelectionSettings,
    readStored: () => Promise<object | null | undefined>,
    level: SettingsLevel,
    options: IntegrationSettingsWriteOptions
  ): Promise<void> {
    if (!AGENT_SELECTION_INTEGRATIONS.has(integrationId)) return;
    const modelGiven = next.model !== undefined;
    const selectionsGiven = next.providerSelections !== undefined;
    if (!modelGiven && !selectionsGiven) return;
    let stored: AgentSelectionSettings | undefined;
    try {
      stored = ((await readStored()) ?? undefined) as AgentSelectionSettings | undefined;
    } catch (e) {
      // Unreadable stored settings are replaced by this write; check everything it saves.
      if (!(e instanceof IntegrationSettingsValidationError)) throw e;
    }

    // The harness these settings' sessions run on: the one saved at this level, else (for a repo)
    // the stored global harness, else the built-in harness.
    const effectiveHarness = async (): Promise<HarnessId> => {
      if (next.harness) return next.harness;
      if (level === "repo") {
        try {
          const global = (await this.getGlobal(integrationId))?.defaults as
            AgentSelectionSettings | undefined;
          if (global?.harness) return global.harness;
        } catch (e) {
          // Unreadable global settings fall back to the built-in harness, as sessions do.
          if (!(e instanceof IntegrationSettingsValidationError)) throw e;
        }
      }
      return DEFAULT_HARNESS;
    };

    // Recheck the model when it or the harness changed: a harness switch can leave the model's
    // provider reachable only through a subscription the new harness cannot use.
    if (
      modelGiven &&
      options.providerConnections &&
      (normalizeModelIdForCompare(next.model) !== normalizeModelIdForCompare(stored?.model) ||
        next.harness !== stored?.harness)
    ) {
      const notConnected = checkModelProviderConnected(
        await effectiveHarness(),
        next.model!,
        options.providerConnections
      );
      if (notConnected) {
        throw new IntegrationSettingsValidationError(
          notConnected.message,
          "provider_not_connected"
        );
      }
    }

    if (
      !selectionsGiven ||
      (JSON.stringify(next.providerSelections) === JSON.stringify(stored?.providerSelections) &&
        next.harness === stored?.harness)
    )
      return;
    const selections = next.providerSelections!;
    try {
      await parseAndValidateProviderSelections(this.db, selections);
      assertProviderSelectionsFitHarness(await effectiveHarness(), selections);
    } catch (e) {
      if (e instanceof ProviderSelectionError || e instanceof ProviderAccountSelectionPolicyError)
        throw new IntegrationSettingsValidationError(e.message);
      throw e;
    }
  }

  /**
   * The classification model of global Slack or Linear settings: present when required, a catalog
   * model of a provider with a classification client, and connected by API key. Like the agent
   * connection checks, these are checked only when the value changed, so other edits (and Reset,
   * which sends the stored model back) still save after a disconnect, or after noop is disabled
   * under a stored noop model; the settings status and the classify route report it instead.
   */
  private async validateClassificationModel(
    integrationId: ClassificationIntegrationId,
    defaults: ClassificationSettings,
    options: IntegrationSettingsWriteOptions
  ): Promise<ClassificationSettings> {
    const value = defaults.classificationModel;
    if (value === undefined || !value.trim()) {
      if (options.requireClassificationModel) {
        throw new IntegrationSettingsValidationError(
          "Choose a classification model: it picks the launch target for messages and issues. " +
            "Use a model from a provider connected by API key under Settings › Model Providers.",
          "classification_model_required"
        );
      }
      if (value === undefined) return defaults;
      const { classificationModel: _blank, ...rest } = defaults;
      return rest;
    }
    // A retired id with a replacement is accepted, as the classify route and the settings status
    // run it as its replacement. It is stored as given, not swapped (saved models are never
    // swapped), so a save that only sends the stored value back never fails because of it.
    const model = normalizeModelId(value);
    const issue = getValidModelOrReplacement(value)
      ? checkClassificationModel(model, options.providerConnections ?? [], {
          noopEnabled: options.noopProviderEnabled,
        })
      : {
          code: "classification_model_unsupported" as const,
          message: `Invalid classification model ID: ${value}`,
        };
    const unsupported = issue?.code === "classification_model_unsupported";
    // Without connections the connection check is skipped (no connection list to check against).
    if (!issue || (!unsupported && !options.providerConnections)) {
      return { ...defaults, classificationModel: model };
    }
    let stored: string | undefined;
    try {
      stored = ((await this.getGlobal(integrationId))?.defaults as ClassificationSettings)
        ?.classificationModel;
    } catch (e) {
      // Unreadable stored settings are replaced by this write; check the new value.
      if (!(e instanceof IntegrationSettingsValidationError)) throw e;
    }
    if (normalizeModelIdForCompare(stored) !== model) {
      throw new IntegrationSettingsValidationError(
        issue.message,
        unsupported ? "classification_model_unsupported" : "provider_not_connected"
      );
    }
    return { ...defaults, classificationModel: model };
  }

  /**
   * Model, reasoning effort and (where the integration has one) harness, checked
   * together. A harness and model saved at the same level must be compatible,
   * like an automation on save. Sparse values merged from other levels can
   * still disagree; launchers refuse incompatible resolved pairs.
   */
  private validateAgentSelection(
    settings: {
      model?: string;
      reasoningEffort?: string;
      harness?: HarnessId;
    },
    level: SettingsLevel
  ): void {
    if (settings.model !== undefined && !isValidModel(settings.model)) {
      throw new IntegrationSettingsValidationError(`Invalid model ID: ${settings.model}`);
    }

    // Deployment defaults are not visible here, so a restricted harness needs
    // an explicit compatible default model at the same settings level.
    if (
      settings.harness !== undefined &&
      settings.model === undefined &&
      getHarnessCapabilities(settings.harness).modelFamilies !== "any"
    ) {
      throw new IntegrationSettingsValidationError(
        `Choose a default model ${getHarnessLabel(settings.harness)} can run.`
      );
    }

    const harnessIncompatibility =
      settings.harness !== undefined && settings.model !== undefined
        ? checkHarnessCompatibility(
            settings.harness,
            settings.model,
            undefined,
            settings.reasoningEffort
          )
        : null;
    if (harnessIncompatibility) {
      throw new IntegrationSettingsValidationError(harnessIncompatibility.message);
    }

    const { model, reasoningEffort } = settings;
    if (model !== undefined && reasoningEffort !== undefined && settings.harness === undefined) {
      const possibleHarnesses = level === "global" ? [DEFAULT_HARNESS] : HARNESS_IDS;
      if (
        !possibleHarnesses.some((harness) =>
          isValidHarnessReasoningEffort(harness, model, reasoningEffort)
        )
      ) {
        throw new IntegrationSettingsValidationError(
          `Invalid reasoning effort "${reasoningEffort}" for model "${model}"`
        );
      }
    }
  }

  private validateAndNormalizeGitHubSettings(
    settings: GitHubBotSettings,
    level: SettingsLevel
  ): GitHubBotSettings {
    this.validateAgentSelection(settings, level);

    if (
      settings.codeReviewInstructions !== undefined &&
      typeof settings.codeReviewInstructions !== "string"
    ) {
      throw new IntegrationSettingsValidationError("codeReviewInstructions must be a string");
    }

    if (
      settings.commentActionInstructions !== undefined &&
      typeof settings.commentActionInstructions !== "string"
    ) {
      throw new IntegrationSettingsValidationError("commentActionInstructions must be a string");
    }

    let normalized = settings;

    for (const key of ["allowedTriggerUsers", "additionalTriggerUsers"] as const) {
      const logins: unknown = settings[key];
      if (logins === undefined) continue;
      if (!Array.isArray(logins) || !logins.every((u) => typeof u === "string")) {
        throw new IntegrationSettingsValidationError(`${key} must be an array of strings`);
      }
      normalized = { ...normalized, [key]: logins.map((u) => u.trim().toLowerCase()) };
    }

    if (settings.autofix !== undefined) {
      normalized = {
        ...normalized,
        autofix: this.validateAndNormalizeGitHubAutofixSettings(settings.autofix),
      };
    }

    return normalized;
  }

  private validateAndNormalizeGitHubAutofixSettings(value: unknown): GitHubAutofixSettings {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new IntegrationSettingsValidationError("autofix must be an object");
    }

    const settings = value as Record<string, unknown>;
    const booleanKeys = [
      "enabled",
      "reviewsEnabled",
      "prCommentsEnabled",
      "openInspectReviewsEnabled",
    ] as const;
    for (const key of booleanKeys) {
      if (settings[key] !== undefined && typeof settings[key] !== "boolean") {
        throw new IntegrationSettingsValidationError(`autofix.${key} must be a boolean`);
      }
    }

    const allowedReviewBots = settings.allowedReviewBots;
    if (
      allowedReviewBots !== undefined &&
      (!Array.isArray(allowedReviewBots) ||
        !allowedReviewBots.every((login) => typeof login === "string"))
    ) {
      throw new IntegrationSettingsValidationError(
        "autofix.allowedReviewBots must be an array of strings"
      );
    }

    const maxAttempts = settings.maxAttemptsPerPrPer24Hours;

    const normalized: GitHubAutofixSettings = {};
    for (const key of booleanKeys) {
      if (typeof settings[key] === "boolean") normalized[key] = settings[key];
    }
    if (Array.isArray(allowedReviewBots)) {
      normalized.allowedReviewBots = Array.from(
        new Set(allowedReviewBots.map((login) => login.trim().toLowerCase()).filter(Boolean))
      );
    }
    if (typeof maxAttempts === "number" || maxAttempts === null) {
      normalized.maxAttemptsPerPrPer24Hours = maxAttempts;
    }
    return normalized;
  }

  private validateLinearSettings(settings: LinearBotSettings, level: SettingsLevel): void {
    this.validateAgentSelection(settings, level);

    if (
      settings.allowUserPreferenceOverride !== undefined &&
      typeof settings.allowUserPreferenceOverride !== "boolean"
    ) {
      throw new IntegrationSettingsValidationError("allowUserPreferenceOverride must be a boolean");
    }

    if (
      settings.allowLabelModelOverride !== undefined &&
      typeof settings.allowLabelModelOverride !== "boolean"
    ) {
      throw new IntegrationSettingsValidationError("allowLabelModelOverride must be a boolean");
    }

    if (
      settings.emitToolProgressActivities !== undefined &&
      typeof settings.emitToolProgressActivities !== "boolean"
    ) {
      throw new IntegrationSettingsValidationError("emitToolProgressActivities must be a boolean");
    }

    if (
      settings.issueSessionInstructions !== undefined &&
      typeof settings.issueSessionInstructions !== "string"
    ) {
      throw new IntegrationSettingsValidationError("issueSessionInstructions must be a string");
    }

    if (
      typeof settings.issueSessionInstructions === "string" &&
      settings.issueSessionInstructions.length > MAX_SESSION_INSTRUCTIONS_LENGTH
    ) {
      throw new IntegrationSettingsValidationError(
        `issueSessionInstructions must be ${MAX_SESSION_INSTRUCTIONS_LENGTH} characters or fewer`
      );
    }
  }

  private validateCodeServerSettings(settings: CodeServerSettings): void {
    if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") {
      throw new IntegrationSettingsValidationError("enabled must be a boolean");
    }
  }

  private validateVncSettings(settings: VncSettings): void {
    if (settings.enabled !== undefined && typeof settings.enabled !== "boolean") {
      throw new IntegrationSettingsValidationError("enabled must be a boolean");
    }
  }

  private validateSlackSettings(
    settings: SlackGlobalSettings,
    level: SettingsLevel
  ): SlackGlobalSettings {
    const allowedKeys =
      level === "global"
        ? new Set([
            "agentNotificationsEnabled",
            "harness",
            "model",
            "providerSelections",
            "mentionsPolicy",
            "unboundChannels",
            "requireLinkedGitHub",
            "routingRules",
            "sessionInstructions",
            "classificationModel",
          ])
        : new Set(["agentNotificationsEnabled"]);

    for (const key of Object.keys(settings)) {
      if (!allowedKeys.has(key)) {
        throw new IntegrationSettingsValidationError(`Unknown slack setting: ${key}`);
      }
    }

    if (
      settings.agentNotificationsEnabled !== undefined &&
      typeof settings.agentNotificationsEnabled !== "boolean"
    ) {
      throw new IntegrationSettingsValidationError("agentNotificationsEnabled must be a boolean");
    }

    if (
      settings.requireLinkedGitHub !== undefined &&
      typeof settings.requireLinkedGitHub !== "boolean"
    ) {
      throw new IntegrationSettingsValidationError("requireLinkedGitHub must be a boolean");
    }

    this.validateAgentSelection(settings, level);

    if (
      settings.mentionsPolicy !== undefined &&
      !SLACK_MENTIONS_POLICIES.includes(settings.mentionsPolicy)
    ) {
      throw new IntegrationSettingsValidationError(
        `mentionsPolicy must be one of: ${SLACK_MENTIONS_POLICIES.join(", ")}`
      );
    }

    if (
      settings.sessionInstructions !== undefined &&
      typeof settings.sessionInstructions !== "string"
    ) {
      throw new IntegrationSettingsValidationError("sessionInstructions must be a string");
    }

    if (
      typeof settings.sessionInstructions === "string" &&
      settings.sessionInstructions.length > MAX_SESSION_INSTRUCTIONS_LENGTH
    ) {
      throw new IntegrationSettingsValidationError(
        `sessionInstructions must be ${MAX_SESSION_INSTRUCTIONS_LENGTH} characters or fewer`
      );
    }

    // Routing rules are workspace-wide (the allowedKeys gate above already
    // rejects them at the per-repo level). Validate structure here; normalize
    // for storage. Target existence is not checked (the repo list isn't
    // available at this layer) — the bot skips stale targets at match time.
    if (settings.routingRules !== undefined) {
      return { ...settings, routingRules: this.validateRoutingRules(settings.routingRules) };
    }

    return settings;
  }

  private validateRoutingRules(rules: unknown): SlackRoutingRule[] {
    if (!Array.isArray(rules)) {
      throw new IntegrationSettingsValidationError("routingRules must be an array");
    }
    if (rules.length > MAX_SLACK_ROUTING_RULES) {
      throw new IntegrationSettingsValidationError(
        `routingRules cannot exceed ${MAX_SLACK_ROUTING_RULES} entries`
      );
    }
    const parsedRules: SlackRoutingRule[] = [];
    for (const rule of rules) {
      if (typeof rule !== "object" || rule === null) {
        throw new IntegrationSettingsValidationError("each routing rule must be an object");
      }
      const parsedRule = slackRoutingRuleSchema.safeParse(rule);
      if (!parsedRule.success) {
        throw new IntegrationSettingsValidationError("each routing rule must be an object");
      }
      const { keyword, target, targetType } = parsedRule.data;
      if (keyword.trim() === "") {
        throw new IntegrationSettingsValidationError(
          "routing rule keyword must be a non-empty string"
        );
      }
      if (keyword.trim().length > MAX_SLACK_ROUTING_KEYWORD_LENGTH) {
        throw new IntegrationSettingsValidationError(
          `routing rule keyword must be ${MAX_SLACK_ROUTING_KEYWORD_LENGTH} characters or fewer`
        );
      }
      if (targetType === "none") {
        if (target.trim() !== "none") {
          throw new IntegrationSettingsValidationError(
            "routing rule target must be none when targetType is none"
          );
        }
      } else if (targetType === "environment") {
        // The stable environment id, never the rename-able display name.
        if (!isEnvironmentId(target.trim())) {
          throw new IntegrationSettingsValidationError(
            "routing rule target must be an environment id (env_…) when targetType is environment"
          );
        }
        // The owner segment excludes ":" (GitHub forbids it) so a repository
        // target can never collide with the bots' "env:<id>" value encoding.
      } else {
        const repository = parseRepositoryFullName(target.trim());
        if (
          !repository ||
          /[\s:]/.test(repository.repoOwner) ||
          /[\s/]/.test(repository.repoName)
        ) {
          throw new IntegrationSettingsValidationError(
            "routing rule target must be a repository in owner/name form"
          );
        }
      }
      parsedRules.push(parsedRule.data);
    }
    return normalizeRoutingRules(parsedRules);
  }
}

function normalizeModelIdForCompare(model: string | undefined): string | undefined {
  return model === undefined ? undefined : normalizeModelId(model);
}

export interface ResolvedIntegrationConfig<TRepo extends object = Record<string, unknown>> {
  enabledRepos: string[] | null;
  settings: TRepo;
}

/**
 * Apply runtime defaults to raw Slack settings.
 *
 * Reads the partially-typed shape returned by `getResolvedConfig("slack", ...)`
 * and produces the canonical view used by the route handler and the DO
 * lifecycle factory: a definite boolean for the master gate, and a definite
 * mention policy. Avoids re-applying `=== true` and `?? "allow"` at every
 * call site.
 */
export function resolveSlackSettings(raw: Partial<SlackGlobalSettings> | undefined): {
  agentNotificationsEnabled: boolean;
  mentionsPolicy: SlackMentionsPolicy;
} {
  return {
    agentNotificationsEnabled: raw?.agentNotificationsEnabled === true,
    mentionsPolicy: raw?.mentionsPolicy ?? DEFAULT_MENTIONS_POLICY,
  };
}
