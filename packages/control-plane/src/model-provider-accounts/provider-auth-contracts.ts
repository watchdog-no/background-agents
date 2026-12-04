import { z } from "zod";
import {
  subscriptionProviderIdSchema,
  type ProviderAuthMode,
  type SessionModelProviderAuth,
  type SessionProviderAuthMode,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";

export type ModelProviderId = SubscriptionProviderId;
export type { ProviderAuthMode };

export type SessionModelProviderAuthInput = SessionModelProviderAuth & {
  inheritedFromSessionId?: string | null;
};

export function assertModelProviderId(provider: string): asserts provider is ModelProviderId {
  if (!subscriptionProviderIdSchema.safeParse(provider).success) {
    throw new Error(`Unsupported model provider: ${provider}`);
  }
}

export function assertProviderAuthSelection(
  provider: string,
  authMode: SessionProviderAuthMode,
  providerAccountId: string | null | undefined
): asserts provider is ModelProviderId {
  assertModelProviderId(provider);
  if (
    (authMode === "provider_account" && !providerAccountId) ||
    (authMode !== "provider_account" && providerAccountId != null)
  ) {
    throw new Error(`Invalid ${provider} provider auth selection`);
  }
}

/**
 * Credential schema version of API-key connections. Distinct from the
 * subscription adapters' versions: an api_key row never reaches an adapter.
 */
export const API_KEY_CREDENTIAL_SCHEMA_VERSION = 100;

export const apiKeyCredentialPayloadSchema = z.object({
  kind: z.literal("api_key"),
  fields: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())])),
});

export type ApiKeyCredentialPayload = z.infer<typeof apiKeyCredentialPayloadSchema>;
