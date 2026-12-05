import {
  DEFAULT_HARNESS,
  checkModelProviderConnected,
  filterModelOptionsForProviders,
  filterModelsForHarness,
  getHarnessLabel,
  harnessSupportsModel,
  isProviderConnectedForHarness,
  resolveSelectableModel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { getModelProvider, type ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  getModelProviderId,
  getValidModelOrReplacement,
  type ModelCategory,
  type ReasoningEffort,
  type ValidModel,
} from "@open-inspect/shared/models";
import {
  resolveModelPreference,
  resolvePreferenceForModel,
  type ModelPreference,
} from "@/lib/model-selection";

/** Model picker groups reduced to the models the harness can run. */
export function filterModelOptionsForHarness(
  harness: HarnessId,
  options: ModelCategory[]
): ModelCategory[] {
  return options
    .map((group) => ({
      ...group,
      models: group.models.filter((model) => harnessSupportsModel(harness, model.id)),
    }))
    .filter((group) => group.models.length > 0);
}

/**
 * Picker groups for a harness: the models it can run whose provider it can reach through
 * `providerConnections`. Undefined connections (status unknown) hide nothing for the provider.
 */
export function selectableModelOptionsForHarness(
  harness: HarnessId,
  options: ModelCategory[],
  providerConnections: readonly ProviderConnection[] | undefined
): ModelCategory[] {
  return filterModelOptionsForHarness(
    harness,
    providerConnections
      ? filterModelOptionsForProviders(options, harness, providerConnections)
      : options
  );
}

/**
 * " OpenCode cannot use the connected Anthropic subscription: it needs an API key.", or "" when
 * no subscription-only provider is involved. Shared with the empty-picker notices.
 */
export function subscriptionOnlyNote(
  harnessLabel: string,
  subscriptionOnlyProviders: readonly string[] | undefined
): string {
  if (!subscriptionOnlyProviders || subscriptionOnlyProviders.length === 0) return "";
  const plural = subscriptionOnlyProviders.length > 1 ? "s" : "";
  return ` ${harnessLabel} cannot use the connected ${subscriptionOnlyProviders.join(", ")} subscription${plural}: it needs an API key.`;
}

/**
 * Why a harness has no selectable model, as text for an empty picker, or null when it has one.
 * `harness`: it runs none of the enabled models. `provider_not_connected`: it runs some, but can
 * reach none of their providers; the message says when only subscriptions it cannot use are
 * connected (OpenCode with a Claude subscription alone).
 */
export function describeNoSelectableModel({
  harness,
  enabledModels,
  providerConnections,
}: {
  harness: HarnessId;
  enabledModels: readonly string[];
  providerConnections: readonly ProviderConnection[] | undefined;
}): HarnessModelUnavailable | null {
  const label = getHarnessLabel(harness);
  const harnessModels = filterModelsForHarness(harness, enabledModels);
  if (harnessModels.length === 0) {
    return { reason: "harness", message: `No enabled models can run on ${label}.` };
  }
  if (!providerConnections) return null;
  const reachable = harnessModels.some((model) =>
    isProviderConnectedForHarness(harness, getModelProviderId(model), providerConnections)
  );
  if (reachable) return null;
  const subscriptionOnly = [
    ...new Set(harnessModels.map((model) => getModelProviderId(model))),
  ].flatMap((provider) =>
    provider && providerConnections.some((entry) => entry.id === provider && entry.subscription)
      ? [getModelProvider(provider)?.displayName ?? provider]
      : []
  );
  return {
    reason: "provider_not_connected",
    message: `No enabled model ${label} can run has a connected provider.${subscriptionOnlyNote(label, subscriptionOnly)} Connect a provider under Settings › Model Providers.`,
    subscriptionOnlyProviders: subscriptionOnly,
  };
}

/**
 * Whether picking a harness must clear the current model (+effort): a set
 * model the new effective harness cannot run. Shared by the integration
 * settings forms (GitHub and Linear global and repo rows, Slack global) so the
 * picker can never silently produce a pair the harness cannot run — mirroring
 * the composer behavior. An unset harness means the built-in default.
 */
export function shouldClearModelForHarness(harness: HarnessId | undefined, model: string): boolean {
  return model !== "" && !harnessSupportsModel(harness ?? DEFAULT_HARNESS, model);
}

/**
 * Why nothing may be submitted: `harness` when the harness can run none of the enabled models,
 * `provider_not_connected` when it can run some, but none of their providers is connected.
 */
export type HarnessModelUnavailableReason = "harness" | "provider_not_connected";

export interface HarnessModelUnavailable {
  reason: HarnessModelUnavailableReason;
  message: string;
  /**
   * For `provider_not_connected`: display names of providers connected only by a subscription
   * the harness cannot use, so the empty state can say an API key is needed.
   */
  subscriptionOnlyProviders?: string[];
}

export type HarnessModelAvailability =
  | { status: "loading" }
  | { status: "available" }
  | ({ status: "unavailable" } & HarnessModelUnavailable);

export interface HarnessModelSelection {
  /** Whether `model` may be submitted; anything else holds submission. */
  availability: HarnessModelAvailability;
  /** Picker groups holding only the enabled models the harness can run. */
  options: ModelCategory[];
  model: ValidModel;
  reasoningEffort?: ReasoningEffort;
}

/**
 * The one harness-aware model selection every composer derives its picker,
 * its submitted model and its submit gate from. Only enabled models the
 * harness can run, from a provider the harness can reach, are offered; a
 * preference outside them resolves to one that is (`resolveSelectableModel`).
 * Without `providerConnections` (status unknown) no model is hidden for its provider.
 * While the enabled set loads, or when no model is selectable, the preference
 * stands for display only and `availability` says why nothing may be sent.
 */
export function resolveHarnessModelSelection({
  harness,
  preference,
  enabledModels,
  enabledModelOptions,
  providerConnections,
  holdUnconnectedPreference = false,
  loading,
}: {
  harness: HarnessId;
  preference: ModelPreference;
  enabledModels: readonly string[];
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  /**
   * Keep a preferred model that is enabled and runnable but whose provider the harness cannot
   * reach, and report it unavailable with the reason, instead of substituting a model from
   * another provider. An existing session uses this so its provider never changes silently.
   */
  holdUnconnectedPreference?: boolean;
  loading: boolean;
}): HarnessModelSelection {
  const options = selectableModelOptionsForHarness(
    harness,
    enabledModelOptions,
    providerConnections
  );
  if (loading) {
    return {
      availability: { status: "loading" },
      options,
      ...resolveModelPreference(preference, undefined, harness),
    };
  }
  const harnessModels = filterModelsForHarness(harness, enabledModels);
  const desired = getValidModelOrReplacement(preference.model);
  if (holdUnconnectedPreference && providerConnections && desired) {
    const notConnected = harnessModels.includes(desired)
      ? checkModelProviderConnected(harness, desired, providerConnections)
      : null;
    if (notConnected) {
      return {
        availability: {
          status: "unavailable",
          reason: "provider_not_connected",
          message: notConnected.message,
        },
        options,
        ...resolvePreferenceForModel(preference, desired, harness),
      };
    }
  }
  const model = resolveSelectableModel({
    model: preference.model,
    enabledModels: harnessModels,
    providerConnections,
    harness,
  });
  if (!model) {
    const unavailable = describeNoSelectableModel({
      harness,
      enabledModels,
      providerConnections,
    }) ?? {
      reason: "harness" as const,
      message: `No enabled models can run on ${getHarnessLabel(harness)}.`,
    };
    return {
      availability: { status: "unavailable", ...unavailable },
      options,
      ...resolveModelPreference(preference, undefined, harness),
    };
  }
  return {
    availability: { status: "available" },
    options,
    ...resolvePreferenceForModel(preference, model, harness),
  };
}
