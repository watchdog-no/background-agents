import {
  checkHarnessCompatibility,
  checkModelProviderConnected,
  filterModelsForHarness,
  getHarnessReasoningConfig,
  getHarnessCapabilities,
  getHarnessLabel,
  isProviderConnectedForHarness,
  isValidHarnessReasoningEffort,
  resolveHarnessModel,
  resolveSelectableModel,
  type HarnessCompatibilityError,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type { ModelProviderId, ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  DEFAULT_MODEL,
  getModelProviderId,
  getValidModelOrDefault,
  getValidModelOrReplacement,
  isValidReasoningEffort,
  normalizeModelId,
  resolveEnabledModel,
  type ReasoningEffort,
  type ValidModel,
} from "@open-inspect/shared/models";
import { ModelPreferencesStore } from "./db/model-preferences";
import type { SqlDatabase } from "./db/sql-database";
import type {
  ModelProviderSelections,
  SessionProviderAuthMode,
} from "@open-inspect/shared/types/provider-accounts";
import { resolveSessionProviderAuth } from "./session/provider-account-resolution";
import { json } from "./http/responses";

export class HarnessAdmissionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
    /** Set for errors a client should recognize; today only `provider_not_connected`. */
    readonly code?: "provider_not_connected",
    readonly provider?: ModelProviderId
  ) {
    super(message);
  }

  static fromCompatibility(incompatible: HarnessCompatibilityError): HarnessAdmissionError {
    return incompatible.code === "provider_not_connected"
      ? new HarnessAdmissionError(
          incompatible.message,
          400,
          incompatible.code,
          incompatible.provider
        )
      : new HarnessAdmissionError(incompatible.message);
  }
}

/**
 * The JSON error envelope for a compatibility or admission error. A provider that is not connected
 * also carries `code: "provider_not_connected"` and the catalog `provider` id, so bots can tell it
 * apart from other rejections; the message already names the provider and where to connect it.
 */
export function harnessErrorResponse(
  cause: HarnessAdmissionError | HarnessCompatibilityError
): Response {
  const status = cause instanceof HarnessAdmissionError ? cause.status : 400;
  return json(
    {
      error: cause.message,
      ...(cause.code === "provider_not_connected"
        ? { code: cause.code, ...(cause.provider ? { provider: cause.provider } : {}) }
        : {}),
    },
    status
  );
}

/**
 * Throw when the harness cannot reach the model's provider through its connections; a no-op when
 * the status is not given.
 */
export function assertModelProviderConnected(
  harness: HarnessId,
  model: string,
  providerConnections: readonly ProviderConnection[] | undefined
): void {
  if (!providerConnections) return;
  const notConnected = checkModelProviderConnected(harness, model, providerConnections);
  if (notConnected) throw HarnessAdmissionError.fromCompatibility(notConnected);
}

/** The internal session boundary must retain the public admission's exact native choice. */
export function resolveHarnessInitialization(
  harness: HarnessId,
  input: { model?: string; reasoningEffort?: string | null }
): { model: string; reasoningEffort?: string } {
  const model = resolveHarnessModel(harness, input.model);
  if (getHarnessCapabilities(harness).selectionPolicy === "legacy_fallback")
    return { model, reasoningEffort: input.reasoningEffort ?? undefined };
  const incompatible = checkHarnessCompatibility(harness, model, undefined, input.reasoningEffort);
  if (incompatible) throw HarnessAdmissionError.fromCompatibility(incompatible);
  return {
    model,
    reasoningEffort: input.reasoningEffort ?? getHarnessReasoningConfig(harness, model)?.default,
  };
}

/**
 * Resolve new execution selections without silently replacing an explicit Codex model.
 *
 * With `providerConnections`, the model's provider must be connected. An explicit model is never
 * replaced; an omitted (or unrecognized legacy) model resolves to the deployment default when its
 * provider is connected, else to the first enabled model the harness can run from a connected
 * provider, so a deployment that has not connected the default's provider still works.
 */
export async function resolveHarnessSelection(
  db: SqlDatabase,
  input: {
    harness: HarnessId;
    model?: string | null;
    reasoningEffort?: string | null;
    providerConnections?: readonly ProviderConnection[];
  },
  enabledModels?: readonly ValidModel[]
): Promise<{ model: ValidModel; reasoningEffort: ReasoningEffort | null }> {
  const { providerConnections } = input;
  if (getHarnessCapabilities(input.harness).selectionPolicy === "legacy_fallback") {
    const model = await resolveLegacyModel(db, input, enabledModels);
    const incompatible = checkHarnessCompatibility(
      input.harness,
      model,
      undefined,
      undefined,
      providerConnections
    );
    if (incompatible) throw HarnessAdmissionError.fromCompatibility(incompatible);
    return {
      model,
      reasoningEffort:
        input.reasoningEffort && isValidReasoningEffort(model, input.reasoningEffort)
          ? (input.reasoningEffort as ReasoningEffort)
          : null,
    };
  }
  // Storage failures deliberately fail closed; a fallback catalog is not an
  // authorization to run a disabled model.
  const enabled = filterModelsForHarness(
    input.harness,
    enabledModels ?? (await new ModelPreferencesStore(db).getEnabledModels())
  );
  const model =
    input.model == null
      ? (enabled.find(
          (candidate) =>
            !providerConnections ||
            isProviderConnectedForHarness(
              input.harness,
              getModelProviderId(candidate),
              providerConnections
            )
        ) ?? enabled[0])
      : normalizeModelId(input.model);
  if (model === undefined)
    throw new HarnessAdmissionError(
      `No qualified ${getHarnessLabel(input.harness)} model is enabled. Enable a compatible model in Settings.`,
      409
    );
  const incompatible = checkHarnessCompatibility(
    input.harness,
    model,
    undefined,
    input.reasoningEffort,
    providerConnections
  );
  if (incompatible) throw HarnessAdmissionError.fromCompatibility(incompatible);
  if (!enabled.includes(model as (typeof enabled)[number]))
    throw new HarnessAdmissionError(`Model "${model}" is not enabled for this deployment.`);
  return {
    model: model as ValidModel,
    reasoningEffort: (input.reasoningEffort ??
      getHarnessReasoningConfig(input.harness, model)?.default ??
      null) as ReasoningEffort | null,
  };
}

/**
 * A legacy harness keeps an explicit catalog model as is and defaults anything else. When the
 * default's provider is not connected, the first enabled model the harness can run from a
 * connected provider is used instead; with none, the default stays so admission names it.
 */
async function resolveLegacyModel(
  db: SqlDatabase,
  input: {
    harness: HarnessId;
    model?: string | null;
    providerConnections?: readonly ProviderConnection[];
  },
  enabledModels?: readonly ValidModel[]
): Promise<ValidModel> {
  const explicit = getValidModelOrReplacement(input.model);
  const model = explicit ?? DEFAULT_MODEL;
  if (
    explicit ||
    !input.providerConnections ||
    isProviderConnectedForHarness(
      input.harness,
      getModelProviderId(model),
      input.providerConnections
    )
  )
    return model;
  let enabled: readonly ValidModel[];
  try {
    enabled = enabledModels ?? (await new ModelPreferencesStore(db).getEnabledModels());
  } catch {
    // Legacy admission never depended on the preferences store; without it, admission names the
    // default's provider instead of guessing a substitute.
    return model;
  }
  return (
    resolveSelectableModel({
      model,
      enabledModels: enabled,
      providerConnections: input.providerConnections,
      harness: input.harness,
    }) ?? model
  );
}

/**
 * Recheck mutable deployment policy before execution, without changing legacy dispatch semantics.
 * With `providerConnections`, every harness also requires the model's provider to be connected: a
 * provider disconnected after a session or automation was created fails here, before a sandbox.
 */
export async function validateHarnessExecution(
  db: SqlDatabase,
  input: { harness: HarnessId; model: string; reasoningEffort?: string | null },
  providerAuthModes?: Readonly<Partial<Record<string, SessionProviderAuthMode>>>,
  providerConnections?: readonly ProviderConnection[]
): Promise<void> {
  assertModelProviderConnected(input.harness, input.model, providerConnections);
  if (getHarnessCapabilities(input.harness).selectionPolicy === "legacy_fallback") return;
  await resolveHarnessSelection(db, input);
  const incompatible = checkHarnessCompatibility(
    input.harness,
    input.model,
    providerAuthModes,
    input.reasoningEffort
  );
  if (incompatible) throw HarnessAdmissionError.fromCompatibility(incompatible);
}

/** Validate live defaults on save, but never turn them into persisted automation pins. */
export async function validateHarnessAutomationAuth(
  db: SqlDatabase,
  harness: HarnessId,
  model: string,
  explicit: ModelProviderSelections
): Promise<void> {
  if (getHarnessCapabilities(harness).selectionPolicy === "legacy_fallback") return;
  const resolved = await resolveSessionProviderAuth(db, { harness, unattended: true, explicit });
  const incompatible = checkHarnessCompatibility(
    harness,
    model,
    Object.fromEntries(resolved.map((auth) => [auth.provider, auth.authMode]))
  );
  if (incompatible) throw HarnessAdmissionError.fromCompatibility(incompatible);
}

/**
 * An inherited effort (from a parent, the stored automation or the session) applies
 * only when the destination model supports it; otherwise the destination's own
 * default applies. Explicit efforts are never inherited and are validated as given.
 */
export function inheritReasoningEffort(
  harness: HarnessId,
  model: string,
  inherited: string | null | undefined
): string | undefined {
  return inherited && isValidHarnessReasoningEffort(harness, model, inherited)
    ? inherited
    : undefined;
}

/** Children inherit only efforts valid for their selected model. Native defaults must be enabled. */
export async function resolveChildHarnessSelection(
  db: SqlDatabase,
  parent: { harness: HarnessId; model: string; reasoningEffort: string | null },
  requested: { model?: string; reasoningEffort?: string },
  enabledModels: ValidModel[],
  providerConnections?: readonly ProviderConnection[]
): Promise<{ model: ValidModel; reasoningEffort: ReasoningEffort | null }> {
  const strict = getHarnessCapabilities(parent.harness).selectionPolicy === "strict";
  const inheritedModel = getValidModelOrDefault(requested.model ?? parent.model);
  const compatible = strict ? filterModelsForHarness(parent.harness, enabledModels) : enabledModels;
  // A legacy child keeps the inherited model when it is enabled; otherwise it takes an enabled
  // substitute, from a connected provider when the connection status is known. An inherited model
  // whose provider is no longer connected is kept so admission refuses it (provider_not_connected),
  // as on strict harnesses: silently running the child on another provider would bill elsewhere.
  const inheritedReachable =
    !providerConnections ||
    isProviderConnectedForHarness(
      parent.harness,
      getModelProviderId(inheritedModel),
      providerConnections
    );
  const model = strict
    ? (requested.model ?? compatible.find((model) => model === inheritedModel) ?? compatible[0])
    : !inheritedReachable
      ? inheritedModel
      : requested.model === undefined && providerConnections
        ? (resolveSelectableModel({
            model: inheritedModel,
            enabledModels,
            providerConnections,
            harness: parent.harness,
          }) ?? inheritedModel)
        : resolveEnabledModel({ model: inheritedModel, enabledModels });
  const inheritedEffort = model
    ? inheritReasoningEffort(parent.harness, model, parent.reasoningEffort)
    : undefined;
  if (
    requested.reasoningEffort !== undefined &&
    model &&
    !isValidHarnessReasoningEffort(parent.harness, model, requested.reasoningEffort)
  ) {
    const validEfforts = getHarnessReasoningConfig(parent.harness, model)?.efforts;
    const suffix = validEfforts?.length
      ? ` Valid efforts: ${validEfforts.join(", ")}`
      : " This model does not support reasoning effort overrides.";
    throw new HarnessAdmissionError(
      `Invalid reasoning effort "${requested.reasoningEffort}" for model "${model}".${suffix}`
    );
  }
  return resolveHarnessSelection(
    db,
    {
      harness: parent.harness,
      model,
      reasoningEffort: requested.reasoningEffort ?? inheritedEffort,
      providerConnections,
    },
    enabledModels
  );
}

/** Metadata-only automation edits must not depend on current execution availability. */
export async function resolveHarnessAutomationUpdate(
  db: SqlDatabase,
  existing: { model: string; reasoningEffort: string | null },
  input: {
    harness: HarnessId;
    model?: string;
    reasoningEffort?: string | null;
    executionChanged: boolean;
    /** Checked only when the execution changes; a metadata edit keeps a disconnected model. */
    providerConnections?: readonly ProviderConnection[];
  }
): Promise<{ model: string; reasoningEffort: string | null }> {
  const model =
    input.model === undefined ? existing.model : resolveHarnessModel(input.harness, input.model);
  if (input.executionChanged)
    assertModelProviderConnected(input.harness, model, input.providerConnections);
  if (getHarnessCapabilities(input.harness).selectionPolicy === "strict" && input.executionChanged)
    return resolveHarnessSelection(db, {
      harness: input.harness,
      model,
      providerConnections: input.providerConnections,
      reasoningEffort:
        input.reasoningEffort !== undefined
          ? input.reasoningEffort
          : inheritReasoningEffort(input.harness, model, existing.reasoningEffort),
    });
  if (!input.executionChanged) return { model, reasoningEffort: existing.reasoningEffort };
  const effort =
    input.reasoningEffort !== undefined ? input.reasoningEffort : existing.reasoningEffort;
  return {
    model,
    reasoningEffort:
      effort && isValidReasoningEffort(model, effort) ? (effort as ReasoningEffort) : null,
  };
}
