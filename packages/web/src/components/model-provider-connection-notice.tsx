"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsModel,
  isProviderConnectedForHarness,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  apiKeyCredentialName,
  getModelProvider,
  withIndefiniteArticle,
  type ModelProviderId,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import { getModelProviderId, type ModelCategory } from "@open-inspect/shared/models";
import { subscriptionNoun } from "@/lib/credential-copy";
import { formatModelNameLower } from "@/lib/format";
import { describeNoSelectableModel, subscriptionOnlyNote } from "@/lib/session-harness";

export const MODEL_PROVIDERS_SETTINGS_HREF = "/settings?tab=model-providers";
const DEFAULT_LINK_LABEL = "Settings › Model Providers";

/** Links to the Model Providers settings tab, where providers are connected. */
export function ModelProvidersSettingsLink({
  children = DEFAULT_LINK_LABEL,
}: {
  children?: ReactNode;
}) {
  return (
    <Link href={MODEL_PROVIDERS_SETTINGS_HREF} className="text-accent hover:underline">
      {children}
    </Link>
  );
}

export interface UnconnectedModelProvider {
  id: ModelProviderId;
  displayName: string;
  /**
   * A subscription is connected, but the harness cannot use it: the model needs an API key
   * (OpenCode with a Claude subscription alone).
   */
  subscriptionOnly: boolean;
}

function unconnectedProvider(
  provider: ModelProviderId,
  providerConnections: readonly ProviderConnection[]
): UnconnectedModelProvider {
  return {
    id: provider,
    displayName: getModelProvider(provider)?.displayName ?? provider,
    subscriptionOnly: providerConnections.some(
      (entry) => entry.id === provider && entry.subscription
    ),
  };
}

/**
 * The provider a model needs when the harness cannot reach it through the current connections,
 * else null. Unknown connection status (`providerConnections` undefined) counts as connected, so
 * nothing is flagged before it loads. Models from no catalog provider are never flagged.
 */
export function unconnectedModelProvider(
  model: string | null | undefined,
  harness: HarnessId,
  providerConnections: readonly ProviderConnection[] | undefined
): UnconnectedModelProvider | null {
  if (!model || !providerConnections) return null;
  const provider = getModelProviderId(model);
  if (!provider || isProviderConnectedForHarness(harness, provider, providerConnections)) {
    return null;
  }
  return unconnectedProvider(provider, providerConnections);
}

/**
 * Harness-free form for places with no harness (Settings › Models): a model counts as connected
 * when some harness that runs it can reach its provider. Null while the status is unknown.
 */
export function unconnectedModelProviderForAnyHarness(
  model: string,
  providerConnections: readonly ProviderConnection[] | undefined
): UnconnectedModelProvider | null {
  if (!providerConnections) return null;
  const provider = getModelProviderId(model);
  if (!provider) return null;
  const reachable = HARNESS_IDS.some(
    (harness) =>
      harnessSupportsModel(harness, model) &&
      isProviderConnectedForHarness(harness, provider, providerConnections)
  );
  return reachable ? null : unconnectedProvider(provider, providerConnections);
}

/**
 * Harnesses that can run a model, when only some of them can reach its provider (a provider
 * connected by subscription alone), else null: the model is unreachable, or every harness that
 * runs it can use the connection. Settings › Models notes these, e.g. "Claude Agent only".
 */
export function harnessesReachingModel(
  model: string,
  providerConnections: readonly ProviderConnection[] | undefined
): HarnessId[] | null {
  if (!providerConnections) return null;
  const provider = getModelProviderId(model);
  if (!provider) return null;
  const runners = HARNESS_IDS.filter((harness) => harnessSupportsModel(harness, model));
  const reaching = runners.filter((harness) =>
    isProviderConnectedForHarness(harness, provider, providerConnections)
  );
  return reaching.length > 0 && reaching.length < runners.length ? reaching : null;
}

/**
 * Option label for a saved model the harness cannot reach, e.g. "claude sonnet (Anthropic not
 * connected)", or "(Anthropic API key needed)" when only a subscription it cannot use is connected;
 * the needed credential is named per provider, e.g. "(Google Vertex AI service account needed)".
 */
export function unconnectedModelLabel(model: string, provider: UnconnectedModelProvider): string {
  const state = provider.subscriptionOnly
    ? `${apiKeyCredentialName(provider.id)} needed`
    : "not connected";
  return `${formatModelNameLower(model)} (${provider.displayName} ${state})`;
}

/**
 * Says that a saved model's provider is not connected, what that means for the sessions it
 * starts, and where to connect it. Renders nothing while the model is usable.
 */
export function UnconnectedModelNotice({
  model,
  harness,
  providerConnections,
  consequence,
  className = "text-xs text-warning",
}: {
  model: string | null | undefined;
  harness: HarnessId;
  providerConnections: readonly ProviderConnection[] | undefined;
  /** What happens to new sessions using this model, e.g. "Runs will fail until it is connected." */
  consequence: string;
  className?: string;
}) {
  const provider = unconnectedModelProvider(model, harness, providerConnections);
  if (!provider || !model) return null;
  if (provider.subscriptionOnly) {
    const credential = apiKeyCredentialName(provider.id);
    const connection = subscriptionNoun(provider.id);
    return (
      <p role="status" className={className}>
        {getHarnessLabel(harness)} cannot use the connected {provider.displayName} {connection}:{" "}
        {formatModelNameLower(model)} needs {withIndefiniteArticle(credential)} for{" "}
        {provider.displayName} on this harness. {consequence} Add{" "}
        {withIndefiniteArticle(credential)} in <ModelProvidersSettingsLink />, choose a harness that
        can use the {connection}, or choose a model from a connected provider.
      </p>
    );
  }
  return (
    <p role="status" className={className}>
      {provider.displayName} not connected: {formatModelNameLower(model)} needs it. {consequence}{" "}
      Connect {provider.displayName} in <ModelProvidersSettingsLink /> or choose a model from a
      connected provider.
    </p>
  );
}

/**
 * Why a model picker has nothing selectable when the harness can reach no provider of the models
 * it runs, with the link. `subscriptionOnlyProviders` names providers connected only by a
 * subscription the harness cannot use.
 */
export function NoConnectedModelsMessage({
  harnessLabel,
  subscriptionOnlyProviders,
}: {
  harnessLabel?: string;
  subscriptionOnlyProviders?: readonly string[];
}) {
  return (
    <>
      No enabled model{harnessLabel ? ` ${harnessLabel} can run` : ""} has a connected provider.
      {harnessLabel ? subscriptionOnlyNote(harnessLabel, subscriptionOnlyProviders) : ""} Connect a
      provider in <ModelProvidersSettingsLink /> to choose a model.
    </>
  );
}

/** Empty state for a model picker with nothing selectable because no provider is connected. */
export function NoConnectedModelsNotice({
  harnessLabel,
  subscriptionOnlyProviders,
  className = "text-xs text-destructive",
}: {
  harnessLabel?: string;
  subscriptionOnlyProviders?: readonly string[];
  className?: string;
}) {
  return (
    <p role="alert" className={className}>
      <NoConnectedModelsMessage
        harnessLabel={harnessLabel}
        subscriptionOnlyProviders={subscriptionOnlyProviders}
      />
    </p>
  );
}

/**
 * Empty state for an integration model picker with nothing to offer: names the real cause, the
 * harness running no enabled model, or no reachable provider (with the link). Renders nothing
 * while a model is selectable or the connection status is unknown.
 */
export function NoSelectableModelsNotice({
  harness,
  enabledModelOptions,
  providerConnections,
  className = "text-xs text-destructive",
}: {
  harness: HarnessId;
  /** Every enabled model, before any harness or connection filter. */
  enabledModelOptions: readonly ModelCategory[];
  providerConnections: readonly ProviderConnection[] | undefined;
  className?: string;
}) {
  const unavailable = describeNoSelectableModel({
    harness,
    enabledModels: enabledModelOptions.flatMap((group) => group.models.map((model) => model.id)),
    providerConnections,
  });
  if (!unavailable) return null;
  if (unavailable.reason === "harness") {
    return (
      <p role="alert" className={className}>
        {unavailable.message} Enable one under Settings › Models.
      </p>
    );
  }
  return (
    <NoConnectedModelsNotice
      harnessLabel={getHarnessLabel(harness)}
      subscriptionOnlyProviders={unavailable.subscriptionOnlyProviders}
      className={className}
    />
  );
}
