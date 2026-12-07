"use client";

import { useId } from "react";
import {
  getHarnessesForProvider,
  getHarnessLabel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  apiKeyCredentialName,
  withIndefiniteArticle,
  type ModelProviderConnectionStatus,
} from "@open-inspect/shared/model-providers";
import { isClassificationProvider } from "@open-inspect/shared/classification";
import { getModelProviderId, getValidModelOrReplacement } from "@open-inspect/shared/models";
import {
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderAccount,
  type ModelProviderSelections,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { ProviderAuthControls } from "@/components/provider-auth-controls";
import { ModelProvidersSettingsLink } from "@/components/model-provider-connection-notice";
import { useModelProviders } from "@/hooks/use-model-providers";
import { useProviderAccounts } from "@/hooks/use-provider-accounts";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { apiKeyStatusFor, usableCredentialCount } from "@/lib/provider-credentials";
import { setProviderSelection } from "@/lib/provider-selection";

/**
 * Providers the picker lists for a harness: those whose models the harness can run and that have
 * a connection it can use, plus any provider with a pin (so a pin that stopped working still
 * shows). While connection status is unknown, every provider the harness can run is listed;
 * `accounts` undefined (the caller may not read them) counts as unknown too.
 */
export function integrationAuthProviders(
  harness: HarnessId,
  selections: ModelProviderSelections,
  providers: readonly ModelProviderConnectionStatus[],
  accounts: readonly ModelProviderAccount[] | undefined
): SubscriptionProviderId[] {
  return SUBSCRIPTION_PROVIDER_IDS.filter(
    (provider) =>
      getHarnessesForProvider(provider).includes(harness) &&
      (selections[provider] !== undefined ||
        accounts === undefined ||
        (usableCredentialCount(harness, provider, providers, accounts) ?? 1) > 0)
  );
}

/**
 * The classification model's provider when it needs its own pin: a classification provider that
 * accepts a pin here (from the catalog, such as anthropic, openai, google-vertex or amazon-bedrock) and that `harness` does not run, so the
 * session pickers don't list it. Classification uses the integration's `api_key` pin for that
 * provider and ignores subscription pins, so only a stored-credential pin (API key or service
 * account) is offered and saved for it.
 */
export function classificationOnlyPinProvider(
  harness: HarnessId,
  classificationModel: string | undefined
): SubscriptionProviderId | undefined {
  const model = getValidModelOrReplacement(classificationModel);
  const provider = model ? getModelProviderId(model) : undefined;
  if (!isClassificationProvider(provider)) return undefined;
  const pinnable = (SUBSCRIPTION_PROVIDER_IDS as readonly string[]).includes(provider);
  if (!pinnable || getHarnessesForProvider(provider).includes(harness)) return undefined;
  return provider as SubscriptionProviderId;
}

/**
 * Per-provider "Authentication" pickers for an integration's sessions: the provider's Default
 * connection (unpinned), a specific subscription account, or an API key. Reuses the automation
 * form's `ProviderAuthControls`, listing only connections the harness can use.
 */
export function IntegrationProviderAuthFields({
  harness,
  value,
  onChange,
  disabled,
  description,
  classificationModel,
}: {
  /** The harness the integration's sessions run on at this level. */
  harness: HarnessId;
  value: ModelProviderSelections;
  onChange: (next: ModelProviderSelections) => void;
  disabled?: boolean;
  description?: string;
  /**
   * The integration's classification model (Slack and Linear global settings). When the harness
   * does not run its provider, that provider gets an API-key-only picker used for classification.
   */
  classificationModel?: string;
}) {
  const idPrefix = useId();
  const { hasPermission } = useCurrentUserAuthorization();
  // Without provider_accounts.read the account list is never fetched: treat it as unknown so
  // valid account pins are not shown as unavailable.
  const accountsKnown = hasPermission("provider_accounts.read");
  const providerAccounts = useProviderAccounts();
  const { providers: modelProviders } = useModelProviders();
  const listed = integrationAuthProviders(
    harness,
    value,
    modelProviders,
    accountsKnown ? providerAccounts.accounts : undefined
  );
  const classificationProvider = classificationOnlyPinProvider(harness, classificationModel);

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {description ??
          "How each provider authenticates the sessions this integration starts. Default follows the provider's Default connection in Model Providers."}
      </p>
      {!accountsKnown && (
        <p className="text-xs text-muted-foreground">
          Subscription accounts are not listed: viewing them needs access to provider accounts.
        </p>
      )}
      {listed.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No provider authentication to choose for {getHarnessLabel(harness)} sessions: they use
          each provider&apos;s default connection. To choose one, connect a subscription account or
          API key in <ModelProvidersSettingsLink />.
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {listed.map((provider) => (
            <ProviderAuthControls
              key={provider}
              id={`${idPrefix}-${provider}`}
              provider={provider}
              harness={harness}
              hideUnusable
              accountsKnown={accountsKnown}
              apiKey={apiKeyStatusFor(modelProviders, provider)}
              accounts={providerAccounts.accounts}
              defaultValue={providerAccounts.defaults.find((item) => item.provider === provider)}
              defaultKnown={providerAccounts.defaultsKnown}
              value={value[provider]}
              disabled={disabled || providerAccounts.loading}
              onChange={(selection) => onChange(setProviderSelection(value, provider, selection))}
            />
          ))}
        </div>
      )}
      {classificationProvider && (
        <div className="grid gap-3 sm:grid-cols-2">
          <ProviderAuthControls
            id={`${idPrefix}-${classificationProvider}-classification`}
            provider={classificationProvider}
            harness={harness}
            hideUnusable
            accountsKnown={accountsKnown}
            apiKey={apiKeyStatusFor(modelProviders, classificationProvider)}
            accounts={providerAccounts.accounts}
            defaultValue={providerAccounts.defaults.find(
              (item) => item.provider === classificationProvider
            )}
            defaultKnown={providerAccounts.defaultsKnown}
            value={value[classificationProvider]}
            disabled={disabled || providerAccounts.loading}
            helpText={`Used for classification only: ${getHarnessLabel(harness)} sessions don't run this provider. Classification uses ${withIndefiniteArticle(apiKeyCredentialName(classificationProvider))}; Default is the provider's default ${apiKeyCredentialName(classificationProvider)}.`}
            onChange={(selection) =>
              onChange(setProviderSelection(value, classificationProvider, selection))
            }
          />
        </div>
      )}
    </div>
  );
}

/**
 * Selections to save for a level whose sessions run on `harness`: pins for providers the harness
 * does not run are dropped. The form keeps them while editing, so switching the harness back
 * restores them, but saved they would be invisible (the picker lists only providers the harness
 * runs) and the server revalidates every saved pin when the harness changes, so a stale one would
 * block the save with no control to clear it. The exception is an `api_key` pin for the
 * classification model's provider (`classificationOnlyPinProvider`), which classification uses and
 * the picker shows; a subscription pin for it is dropped, as classification ignores those.
 */
export function providerSelectionsForHarness(
  harness: HarnessId,
  selections: ModelProviderSelections,
  classificationModel?: string
): ModelProviderSelections {
  const classificationProvider = classificationOnlyPinProvider(harness, classificationModel);
  const next: ModelProviderSelections = {};
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = selections[provider];
    if (!selection) continue;
    if (
      getHarnessesForProvider(provider).includes(harness) ||
      (provider === classificationProvider && selection.mode === "api_key")
    ) {
      next[provider] = selection;
    }
  }
  return next;
}

/**
 * Saved form of a global level's selections: those the harness can use
 * (`providerSelectionsForHarness`), with none pinned omitted rather than stored as `{}`.
 */
export function savedProviderSelections(
  harness: HarnessId,
  selections: ModelProviderSelections,
  classificationModel?: string
): ModelProviderSelections | undefined {
  const saved = providerSelectionsForHarness(harness, selections, classificationModel);
  return Object.keys(saved).length > 0 ? saved : undefined;
}
