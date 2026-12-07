/**
 * Agent harness catalog.
 *
 * A session runs on exactly one harness — the agent that sits behind the
 * sandbox runtime's `AgentHarness` seam. The catalog is the declared
 * capability record for each harness, and `checkHarnessCompatibility` is the
 * one rule applied wherever a model or a provider-auth selection enters a
 * session.
 *
 * An id enters the catalog together with the runtime that boots it: the
 * catalog is exactly the set a session can be created on, never a wider set
 * of recognized names.
 */

import { z } from "zod";
import {
  extractProviderAndModel,
  getReasoningConfig,
  getCodexReasoningConfig,
  getModelProviderId,
  getValidModelOrDefault,
  getValidModelOrReplacement,
  isValidModel,
  type ModelCategory,
  normalizeModelId,
  normalizeValidModels,
  VALID_MODELS,
  type ValidModel,
} from "./models";
import {
  DEFAULT_API_KEY_CREDENTIAL_NAME,
  apiKeyCredentialName,
  getModelProvider,
  withIndefiniteArticle,
  type ModelProviderId,
  type ProviderConnection,
} from "./model-providers";
import type {
  ModelProviderSelections,
  ProviderAuthMode,
  SessionProviderAuthMode,
} from "./types/provider-accounts";

export const HARNESS_IDS = ["opencode", "claude", "codex"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];
export const DEFAULT_HARNESS: HarnessId = "opencode";
export const harnessIdSchema = z.enum(HARNESS_IDS);

export interface HarnessCapabilities {
  /** User-facing name. Never "Claude Code" (branding rule). */
  readonly label: string;
  /** Legacy sessions retain historical defaults; strict selections never silently fall back. */
  readonly selectionPolicy: "legacy_fallback" | "strict";
  /** Model providers (catalog id prefixes) the harness can run, or any. */
  readonly modelFamilies: "any" | readonly string[];
  /** Provider id → auth modes the harness can *select* for that provider. */
  readonly providerAuth: Readonly<Partial<Record<string, readonly ProviderAuthMode[]>>>;
  /** How a sandbox restore resumes the conversation. */
  readonly resume: "session_id";
  /** Connects and disconnects personal (user OAuth) MCP servers every turn. */
  readonly personalMcp: boolean;
}

export const HARNESS_CATALOG = {
  opencode: {
    label: "OpenCode",
    selectionPolicy: "legacy_fallback",
    modelFamilies: "any",
    providerAuth: {
      anthropic: ["api_key"],
      openai: ["api_key", "provider_account"],
      xai: ["api_key", "provider_account"],
      // provider_account is the keyless (Application Default Credentials) configuration.
      "google-vertex": ["api_key", "provider_account"],
      // provider_account is the keyless (AWS default credential chain) configuration.
      "amazon-bedrock": ["api_key", "provider_account"],
    },
    resume: "session_id",
    personalMcp: true,
  },
  claude: {
    label: "Claude Agent",
    selectionPolicy: "legacy_fallback",
    modelFamilies: ["anthropic"],
    providerAuth: {
      anthropic: ["api_key", "provider_account"],
    },
    resume: "session_id",
    personalMcp: true,
  },
  codex: {
    label: "Codex",
    selectionPolicy: "strict",
    modelFamilies: ["openai"],
    providerAuth: { openai: ["api_key", "provider_account"] },
    resume: "session_id",
    // MCP servers bind once per thread, so a personal grant could outlive its turn.
    personalMcp: false,
  },
} as const satisfies Record<HarnessId, HarnessCapabilities>;

export function isValidHarness(value: unknown): value is HarnessId {
  return typeof value === "string" && (HARNESS_IDS as readonly string[]).includes(value);
}

/** Resolve a harness from an optional wire value; absent means the built-in harness. */
export function getValidHarnessOrDefault(value: string | null | undefined): HarnessId {
  return isValidHarness(value) ? value : DEFAULT_HARNESS;
}

export function getHarnessCapabilities(harness: HarnessId): HarnessCapabilities {
  // Widen the literal catalog entry to the interface so callers index by string.
  return HARNESS_CATALOG[harness] as HarnessCapabilities;
}

export function getHarnessLabel(harness: HarnessId): string {
  return HARNESS_CATALOG[harness].label;
}

/** Preserve explicit native model ids; only legacy harnesses substitute defaults. */
export function resolveHarnessModel(harness: HarnessId, model?: string | null): string {
  return getHarnessCapabilities(harness).selectionPolicy === "strict"
    ? normalizeModelId(model ?? "")
    : getValidModelOrDefault(model);
}

/** Execution-time reasoning rejection is strict; legacy callers retain their effort fallback. */
export function checkHarnessPromptCompatibility(
  harness: HarnessId,
  model: string,
  reasoningEffort?: string | null
): HarnessCompatibilityError | null {
  return checkHarnessCompatibility(
    harness,
    model,
    undefined,
    getHarnessCapabilities(harness).selectionPolicy === "strict" ? reasoningEffort : undefined
  );
}

/** Routing input, unlike UI preferences, must not bind unreachable strict-harness accounts. */
export function selectHarnessProviderSelections(
  harness: HarnessId,
  selections: ModelProviderSelections
): ModelProviderSelections {
  const capabilities = getHarnessCapabilities(harness);
  if (capabilities.selectionPolicy === "legacy_fallback") return selections;
  return Object.fromEntries(
    Object.entries(selections).filter(
      ([provider]) => capabilities.providerAuth[provider] !== undefined
    )
  );
}

/** Whether the harness can run a model (by its catalog provider prefix). */
export function harnessSupportsModel(harness: HarnessId, model: string): boolean {
  if (harness === "codex") return getCodexReasoningConfig(model) !== undefined;
  // The noop test provider runs on every harness (codex via the noop/codex marker above).
  if (getModelProviderId(model) === "noop") return true;
  const families = getHarnessCapabilities(harness).modelFamilies;
  if (families === "any") return true;
  const { provider } = extractProviderAndModel(model);
  return families.includes(provider);
}

/**
 * Harnesses (in HARNESS_IDS order) that can run at least one catalog model of
 * the provider, hidden models included. Derived, so it follows the catalog.
 */
export function getHarnessesForProvider(provider: ModelProviderId): HarnessId[] {
  const models = VALID_MODELS.filter((model) => getModelProviderId(model) === provider);
  return HARNESS_IDS.filter((harness) =>
    models.some((model) => harnessSupportsModel(harness, model))
  );
}

/**
 * Harnesses (in HARNESS_IDS order) that can run the provider's models and select the given
 * connection type for it: "provider_account" for a subscription, "api_key" for an API key.
 * A provider no harness lists in `providerAuth` (deepseek, ...) has no subscription method and
 * runs on its API key under every harness that can run it.
 */
export function getHarnessesForProviderAuth(
  provider: ModelProviderId,
  mode: ProviderAuthMode
): HarnessId[] {
  const runners = getHarnessesForProvider(provider);
  const listed = HARNESS_IDS.some(
    (harness) => getHarnessCapabilities(harness).providerAuth[provider] !== undefined
  );
  if (!listed) return mode === "api_key" ? runners : [];
  return runners.filter((harness) => harnessSupportsProviderAuth(harness, provider, mode));
}

/**
 * Whether a harness can reach a provider through its current connections: a stored API key (every
 * harness that runs a provider can use its key), or an active subscription account the harness
 * can select (`harnessSupportsProviderAuth(harness, provider, "provider_account")`). OpenCode, for
 * example, reaches Anthropic only through an API key, so a Claude subscription alone does not
 * connect Anthropic for it.
 */
export function isProviderConnectedForHarness(
  harness: HarnessId,
  provider: ModelProviderId | undefined,
  connections: readonly ProviderConnection[]
): boolean {
  if (!provider) return false;
  const connection = connections.find((entry) => entry.id === provider);
  if (!connection) return false;
  return (
    connection.apiKey ||
    (connection.subscription && harnessSupportsProviderAuth(harness, provider, "provider_account"))
  );
}

/**
 * Whether a model can be picked: a catalog model the harness can run whose
 * provider the harness can reach through its connections.
 */
export function isModelSelectable(
  model: string,
  harness: HarnessId,
  connections: readonly ProviderConnection[]
): boolean {
  return (
    isValidModel(model) &&
    harnessSupportsModel(harness, model) &&
    isProviderConnectedForHarness(harness, getModelProviderId(model), connections)
  );
}

/**
 * Drop models whose provider the harness cannot reach, then drop categories left empty. A model
 * option without a `provider` is resolved from its ID. The harness check covers the connection
 * only: filter by harness support separately where a picker needs it.
 */
export function filterModelOptionsForProviders(
  options: ModelCategory[],
  harness: HarnessId,
  connections: readonly ProviderConnection[]
): ModelCategory[] {
  return options
    .map((category) => ({
      ...category,
      models: category.models.filter((model) =>
        isProviderConnectedForHarness(
          harness,
          model.provider ?? getModelProviderId(model.id),
          connections
        )
      ),
    }))
    .filter((category) => category.models.length > 0);
}

/**
 * The model a new session should run when the caller may substitute one: the
 * desired model when it is selectable, else the fallback (the deployment
 * default when omitted), else the first selectable model in `enabledModels`
 * order. "Selectable" means a catalog model the harness can run, enabled, and
 * from a provider the harness can reach. Each filter applies only when its
 * input is given: `enabledModels` omitted counts every catalog model as
 * enabled, and `providerConnections` omitted (connection status unknown) skips
 * the connection filter. Returns null when nothing is selectable; callers then
 * report `checkModelProviderConnected` for the model they would have used.
 *
 * Bots resolving an integration default (and web pickers) use this so that a
 * default whose provider is not connected falls back to a connected model
 * instead of failing every launch. An explicit user choice must not be
 * substituted: check it with `checkHarnessCompatibility` instead.
 */
export function resolveSelectableModel(options: {
  model?: string | null;
  fallbackModel?: string | null;
  enabledModels?: readonly string[];
  providerConnections?: readonly ProviderConnection[];
  harness: HarnessId;
}): ValidModel | null {
  const { harness, providerConnections } = options;
  const enabled = options.enabledModels ? normalizeValidModels(options.enabledModels) : null;
  const selectable = (model: ValidModel) =>
    harnessSupportsModel(harness, model) &&
    (providerConnections === undefined ||
      isProviderConnectedForHarness(harness, getModelProviderId(model), providerConnections)) &&
    (enabled === null || enabled.includes(model));
  const desired = getValidModelOrReplacement(options.model);
  if (desired && selectable(desired)) return desired;
  const fallback = getValidModelOrDefault(options.fallbackModel);
  if (selectable(fallback)) return fallback;
  return (enabled ?? VALID_MODELS).find(selectable) ?? null;
}

/**
 * Whether the harness can run a provider under an auth mode.
 * `legacy_scoped_oauth` passes through only on legacy harnesses. Codex supports
 * connected Settings accounts and explicit API-key routing, never legacy OAuth.
 */
export function harnessSupportsProviderAuth(
  harness: HarnessId,
  provider: string,
  mode: SessionProviderAuthMode
): boolean {
  if (mode === "legacy_scoped_oauth")
    return getHarnessCapabilities(harness).selectionPolicy === "legacy_fallback";
  const modes = getHarnessCapabilities(harness).providerAuth[provider];
  // No row means the harness does not run the provider at all, so it cannot
  // select any auth mode for it either. The model check reports that to the
  // user; the auth resolver falls back to the API key.
  return modes !== undefined && modes.includes(mode);
}

/** Models from a list that the harness can run. */
export function filterModelsForHarness<T extends string>(
  harness: HarnessId,
  models: readonly T[]
): T[] {
  return models.filter((model) => harnessSupportsModel(harness, model));
}

/**
 * The auth mode each explicit provider selection asks for, in the shape
 * `checkHarnessCompatibility` takes. Providers without a selection are left
 * out: they resolve later, against the harness, in the auth resolver.
 */
export function selectedProviderAuthModes(
  selections: ModelProviderSelections
): Partial<Record<string, SessionProviderAuthMode>> {
  return Object.fromEntries(
    Object.entries(selections).flatMap(([provider, selection]) =>
      selection ? [[provider, selection.mode]] : []
    )
  );
}

/**
 * Explicit selections the harness can honour. A selection is dropped only
 * when the harness runs that provider but not in the selected mode (an
 * Anthropic account on OpenCode): kept, it would fail every session or run
 * created with it. A provider the harness does not run at all cannot be
 * reached through it, so that selection survives a switch back untouched.
 * Returns the same object when nothing changes.
 */
export function reconcileProviderSelectionsForHarness(
  harness: HarnessId,
  selections: ModelProviderSelections
): ModelProviderSelections {
  const providerAuth = getHarnessCapabilities(harness).providerAuth;
  const next: ModelProviderSelections = {};
  let changed = false;
  for (const [provider, selection] of Object.entries(selections)) {
    if (!selection) continue;
    const modes = providerAuth[provider];
    if (modes !== undefined && !modes.includes(selection.mode)) {
      changed = true;
      continue;
    }
    next[provider as keyof ModelProviderSelections] = selection;
  }
  return changed ? next : selections;
}

export interface HarnessCompatibilityError {
  readonly code: "model" | "provider_auth" | "reasoning_effort" | "provider_not_connected";
  readonly message: string;
  /** The model's catalog provider, set for `provider_not_connected`. */
  readonly provider?: ModelProviderId;
}

/**
 * The connection half of the compatibility rule: a model runs only while the harness can reach its
 * catalog provider (`isProviderConnectedForHarness`). The message names the provider and where to
 * connect it, and says when only a subscription the harness cannot use is connected, so bots can
 * relay it to users as is. Returns null when connected.
 */
export function checkModelProviderConnected(
  harness: HarnessId,
  model: string,
  connections: readonly ProviderConnection[]
): HarnessCompatibilityError | null {
  const provider = getModelProviderId(model);
  if (!provider || isProviderConnectedForHarness(harness, provider, connections)) return null;
  const name = getModelProvider(provider)?.displayName ?? provider;
  const subscriptionOnly = connections.some((entry) => entry.id === provider && entry.subscription);
  const credential = apiKeyCredentialName(provider);
  const connectedBy =
    credential === DEFAULT_API_KEY_CREDENTIAL_NAME
      ? "by API key"
      : `with ${withIndefiniteArticle(credential)}`;
  const needs = subscriptionOnly
    ? `needs ${name} connected ${connectedBy}: the ${getHarnessLabel(harness)} harness cannot use the connected ${name} subscription`
    : `needs ${name}, which is not connected`;
  return {
    code: "provider_not_connected",
    provider,
    message: `Model "${normalizeModelId(model)}" ${needs}. Connect ${name} under Settings › Model Providers, or choose a model from a connected provider.`,
  };
}

/**
 * The one compatibility rule: can `harness` run `model` under the session's
 * resolved provider-auth modes? Applied at session create, prompt admission,
 * queued-message dispatch, child spawn, automation save, integration launch
 * and settings save, and installation default resolution. Returns null when
 * compatible. Callers refuse incompatible selections rather than switching
 * harnesses.
 */
export function checkHarnessCompatibility(
  harness: HarnessId,
  model: string,
  providerAuthModes?: Readonly<Partial<Record<string, SessionProviderAuthMode>>>,
  reasoningEffort?: string | null,
  /** When given, the model's provider must be connected. Omitted: not checked. */
  providerConnections?: readonly ProviderConnection[]
): HarnessCompatibilityError | null {
  const label = getHarnessLabel(harness);
  if (!harnessSupportsModel(harness, model)) {
    return {
      code: "model",
      message: `Model "${model}" cannot run on the ${label} harness.`,
    };
  }
  if (providerConnections) {
    const notConnected = checkModelProviderConnected(harness, model, providerConnections);
    if (notConnected) return notConnected;
  }
  if (reasoningEffort != null && !isValidHarnessReasoningEffort(harness, model, reasoningEffort)) {
    return {
      code: "reasoning_effort",
      message: `Reasoning effort "${reasoningEffort}" cannot run on ${model} with the ${label} harness.`,
    };
  }
  const { provider } = extractProviderAndModel(model);
  const mode = providerAuthModes?.[provider];
  if (mode && !harnessSupportsProviderAuth(harness, provider, mode)) {
    return {
      code: "provider_auth",
      message:
        mode === "provider_account"
          ? `The ${label} harness cannot use a connected ${provider} account; select an API key for this session.`
          : `The ${label} harness cannot run ${provider} in ${mode} mode.`,
    };
  }
  return null;
}

export function getHarnessReasoningConfig(harness: HarnessId, model: string) {
  return harness === "codex" ? getCodexReasoningConfig(model) : getReasoningConfig(model);
}

export function isValidHarnessReasoningEffort(
  harness: HarnessId,
  model: string,
  effort: string
): boolean {
  return (
    getHarnessReasoningConfig(harness, model)?.efforts.some((value) => value === effort) ?? false
  );
}
