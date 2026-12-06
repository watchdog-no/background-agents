import { apiKeyCredentialName, getModelProvider } from "@open-inspect/shared/model-providers";
import {
  isKeylessSubscriptionProvider,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";

/** What the keyless Vertex connection is called, and the default name of its account. */
export const KEYLESS_DEFAULT_ACCOUNT_NAME = "Application Default Credentials";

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
    ? KEYLESS_DEFAULT_ACCOUNT_NAME
    : SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].subscriptionName;
}

/** "subscription" for OAuth providers, "Application Default Credentials" for keyless ones. */
export function subscriptionNoun(provider: string): string {
  return getModelProvider(provider)?.subscription?.kind === "application_default_credentials"
    ? KEYLESS_DEFAULT_ACCOUNT_NAME
    : "subscription";
}

/** Toast after a subscription-type account is connected or updated. */
export function accountSavedMessage(
  provider: SubscriptionProviderId,
  operation: "create" | "reconnect"
): string {
  return `${subscriptionLabel(provider)} ${operation === "create" ? "connected" : "updated"}`;
}
