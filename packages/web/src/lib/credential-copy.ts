import {
  apiKeyCredentialName,
  getModelProvider,
  isKeylessSubscriptionKind,
} from "@open-inspect/shared/model-providers";
import {
  isKeylessSubscriptionProvider,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";

/** What each keyless subscription kind is called, and the default name of its account. */
const KEYLESS_ACCOUNT_NAMES: Readonly<Record<string, string>> = {
  application_default_credentials: "Application Default Credentials",
  aws_default_credentials: "AWS default credentials",
};

/**
 * What a provider's keyless connection is called, and the default name of its account. Keyless
 * kinds are recognised from the catalog, so a new one needs only a name here.
 */
export function keylessAccountName(provider: string): string {
  const kind = getModelProvider(provider)?.subscription?.kind;
  return (kind && KEYLESS_ACCOUNT_NAMES[kind]) || "Default credentials";
}

/** "service account" -> "Service account": copy that starts a sentence or label. */
export function capitalized(noun: string): string {
  return noun.charAt(0).toUpperCase() + noun.slice(1);
}

/** The provider's stored-credential noun as a label: "API key", "Service account". */
export function credentialLabel(provider: string): string {
  return capitalized(apiKeyCredentialName(provider));
}

/**
 * What a subscription-type connection is called in running text: keyless accounts are not
 * subscriptions.
 */
export function subscriptionLabel(provider: SubscriptionProviderId): string {
  return isKeylessSubscriptionProvider(provider)
    ? keylessAccountName(provider)
    : SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName;
}

/** "subscription" for OAuth providers, the keyless connection's name for keyless ones. */
export function subscriptionNoun(provider: string): string {
  return isKeylessSubscriptionKind(getModelProvider(provider)?.subscription?.kind)
    ? keylessAccountName(provider)
    : "subscription";
}

/** Toast after a subscription-type account is connected or updated. */
export function accountSavedMessage(
  provider: SubscriptionProviderId,
  operation: "create" | "reconnect"
): string {
  return `${subscriptionLabel(provider)} ${operation === "create" ? "connected" : "updated"}`;
}
