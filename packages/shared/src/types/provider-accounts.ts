import { z } from "zod";
import {
  MODEL_PROVIDERS,
  credentialFieldsSchema,
  getModelProvider,
  modelProviderIdSchema,
  type CredentialField,
  type SubscriptionCatalogProviderId,
} from "../model-providers";

export type SubscriptionProviderId = SubscriptionCatalogProviderId;

/**
 * Derived from the provider catalog: every provider with a subscription method.
 * The tuple type comes from the catalog's literal types, the value from filtering it.
 */
export const SUBSCRIPTION_PROVIDER_IDS = MODEL_PROVIDERS.filter(
  (provider) => "subscription" in provider
).map((provider) => provider.id) as unknown as readonly [
  SubscriptionCatalogProviderId,
  ...SubscriptionCatalogProviderId[],
];

export const SUBSCRIPTION_PROVIDER_DISPLAY_METADATA = {
  openai: { displayName: "OpenAI", subscriptionName: "ChatGPT" },
  xai: { displayName: "xAI", subscriptionName: "SuperGrok" },
  anthropic: { displayName: "Anthropic", subscriptionName: "Claude" },
  "google-vertex": {
    displayName: "Google Vertex AI",
    subscriptionName: "Google Vertex AI keyless access",
  },
  "amazon-bedrock": {
    displayName: "Amazon Bedrock",
    subscriptionName: "AWS default credentials",
  },
} as const satisfies Readonly<
  Record<SubscriptionProviderId, { displayName: string; subscriptionName: string }>
>;

export const subscriptionProviderIdSchema = z.enum(SUBSCRIPTION_PROVIDER_IDS);

/**
 * How a provider account is connected from Settings. Device authorization
 * polls the provider for a user-code approval; authorization code sends the
 * user to the provider's consent page and takes the code it shows back
 * (Anthropic's hosted callback displays the code for the user to paste);
 * configure is keyless: the user fills in the provider's non-secret fields and
 * the account is saved directly, with no OAuth (`POST /model-provider-accounts`).
 */
export type ModelProviderAccountConnectionMethod =
  "device_authorization" | "authorization_code" | "configure";
export const MODEL_PROVIDER_ACCOUNT_CONNECTION_METHOD = {
  openai: "device_authorization",
  xai: "device_authorization",
  anthropic: "authorization_code",
  "google-vertex": "configure",
  "amazon-bedrock": "configure",
} as const satisfies Readonly<Record<SubscriptionProviderId, ModelProviderAccountConnectionMethod>>;

export function modelProviderAccountConnectionMethod(
  provider: SubscriptionProviderId
): ModelProviderAccountConnectionMethod {
  return MODEL_PROVIDER_ACCOUNT_CONNECTION_METHOD[provider];
}

/**
 * Providers whose stored credential never refreshes: the token is what the
 * runtime receives (a Claude setup token), or there is no token at all (the
 * keyless Vertex configuration). Verification against the provider is not
 * offered for them.
 */
export const STATIC_CREDENTIAL_PROVIDER_IDS: readonly SubscriptionProviderId[] = [
  "anthropic",
  "google-vertex",
  "amazon-bedrock",
];

/** The non-secret fields a keyless subscription provider stores, from the catalog. */
export function keylessSubscriptionFields(provider: SubscriptionProviderId): CredentialField[] {
  return getModelProvider(provider)?.subscription?.fields ?? [];
}

/** Whether a subscription provider is keyless (configured with fields, no OAuth). */
export function isKeylessSubscriptionProvider(provider: SubscriptionProviderId): boolean {
  return MODEL_PROVIDER_ACCOUNT_CONNECTION_METHOD[provider] === "configure";
}

/** Provider account IDs use the installation's canonical 16-byte hex ID format. */
export const MODEL_PROVIDER_ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/;
export const modelProviderAccountIdSchema = z.string().regex(MODEL_PROVIDER_ACCOUNT_ID_PATTERN);

/** Device authorization transaction IDs use 32 random bytes encoded as lowercase hex. */
export const PROVIDER_DEVICE_AUTHORIZATION_ID_PATTERN = /^[0-9a-f]{64}$/;
export const PROVIDER_DEVICE_AUTHORIZATION_MIN_POLL_INTERVAL_MS = 1_000;
export const PROVIDER_DEVICE_AUTHORIZATION_MAX_POLL_INTERVAL_MS = 60_000;
export const providerDeviceAuthorizationIdSchema = z
  .string()
  .regex(PROVIDER_DEVICE_AUTHORIZATION_ID_PATTERN);

export const providerAuthSelectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("provider_account"),
    accountId: modelProviderAccountIdSchema,
  }),
  // Without `accountId` the provider's default API key applies.
  z.strictObject({
    mode: z.literal("api_key"),
    accountId: modelProviderAccountIdSchema.optional(),
  }),
]);
export type ProviderAuthSelection = z.infer<typeof providerAuthSelectionSchema>;
export const providerAuthModeSchema = z.enum(["provider_account", "api_key"]);
export type ProviderAuthMode = z.infer<typeof providerAuthModeSchema>;

/** Closed, bounded map: one optional selection for each supported subscription provider. */
export const modelProviderSelectionsSchema = z.strictObject({
  openai: providerAuthSelectionSchema.optional(),
  xai: providerAuthSelectionSchema.optional(),
  anthropic: providerAuthSelectionSchema.optional(),
  "google-vertex": providerAuthSelectionSchema.optional(),
  "amazon-bedrock": providerAuthSelectionSchema.optional(),
});
export type ModelProviderSelections = z.infer<typeof modelProviderSelectionsSchema>;

export const modelProviderAccountStatusSchema = z.enum([
  "active",
  "disabled",
  "reconnect_required",
]);
export type ModelProviderAccountStatus = z.infer<typeof modelProviderAccountStatusSchema>;

/** Upper bound for each metadata string; longer provider values are truncated at capture. */
export const PROVIDER_ACCOUNT_METADATA_MAX_LENGTH = 200;

const providerAccountMetadataStringSchema = z
  .string()
  .min(1)
  .max(PROVIDER_ACCOUNT_METADATA_MAX_LENGTH);

/**
 * Non-secret facts about the provider account behind a connection (who it is, not how to
 * authenticate), shown on the settings page. Never holds tokens or credentials.
 */
export const providerAccountMetadataSchema = z.strictObject({
  email: providerAccountMetadataStringSchema.optional(),
  organizationName: providerAccountMetadataStringSchema.optional(),
  plan: providerAccountMetadataStringSchema.optional(),
  displayName: providerAccountMetadataStringSchema.optional(),
});
export type ProviderAccountMetadata = z.infer<typeof providerAccountMetadataSchema>;

/** Trim and cap one provider-supplied metadata value; anything unusable becomes undefined. */
export function sanitizeProviderAccountMetadataValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return trimmed ? trimmed.slice(0, PROVIDER_ACCOUNT_METADATA_MAX_LENGTH) : undefined;
}

/** Build metadata from untrusted values, dropping empty ones; undefined when nothing remains. */
export function buildProviderAccountMetadata(
  values: Partial<Record<keyof ProviderAccountMetadata, unknown>>
): ProviderAccountMetadata | undefined {
  const metadata: ProviderAccountMetadata = {};
  for (const key of ["email", "organizationName", "plan", "displayName"] as const) {
    const value = sanitizeProviderAccountMetadataValue(values[key]);
    if (value) metadata[key] = value;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/** Parse a stored metadata JSON column; malformed or absent values yield undefined. */
export function parseProviderAccountMetadata(raw: string | null | undefined) {
  if (!raw) return undefined;
  try {
    const parsed = providerAccountMetadataSchema.safeParse(JSON.parse(raw));
    return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export const modelProviderAccountSchema = z.strictObject({
  id: modelProviderAccountIdSchema,
  provider: subscriptionProviderIdSchema,
  displayName: z.string().min(1).max(100),
  externalAccountId: z.string().min(1).nullable(),
  status: modelProviderAccountStatusSchema,
  createdBy: z.string().min(1).nullable(),
  updatedBy: z.string().min(1).nullable(),
  lastVerifiedAt: z.number().int().nonnegative().nullable(),
  lastUsedAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  archivedAt: z.number().int().nonnegative().nullable(),
  /** Name of the user who connected the account; absent when unknown or not resolved. */
  createdByName: z.string().min(1).nullable().optional(),
  /** Non-secret facts captured from the provider at connect time. */
  metadata: providerAccountMetadataSchema.optional(),
  /**
   * The non-secret configuration of a keyless account (project, location, labels), for editing.
   * Absent for OAuth accounts.
   */
  config: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())])).optional(),
});
export type ModelProviderAccount = z.infer<typeof modelProviderAccountSchema>;

export type ModelProviderAccountReconnectMethod =
  "device_authorization" | "authorization_code" | "refresh_token" | "configure";

/**
 * Canonical reconnect capability for provider accounts.
 *
 * The provider declares its connection method; the one compatibility rule is
 * that xAI accounts created before device authorization have no bound
 * external identity and keep the one-time refresh-token reconnect path.
 * Anthropic accounts are identity-less by design (the inference scope carries
 * no account id) and always reconnect through the authorization-code flow.
 */
export function modelProviderAccountReconnectMethod(
  account: Pick<ModelProviderAccount, "provider" | "externalAccountId">
): ModelProviderAccountReconnectMethod {
  if (account.provider === "xai" && account.externalAccountId === null) return "refresh_token";
  return modelProviderAccountConnectionMethod(account.provider);
}

export const modelProviderAccountResponseSchema = z.strictObject({
  account: modelProviderAccountSchema,
});
export type ModelProviderAccountResponse = z.infer<typeof modelProviderAccountResponseSchema>;

export const createModelProviderAccountResponseSchema = z.strictObject({
  account: modelProviderAccountSchema,
  reconnectedExisting: z.boolean(),
});
export type CreateModelProviderAccountResponse = z.infer<
  typeof createModelProviderAccountResponseSchema
>;

export const modelProviderAccountsResponseSchema = z.strictObject({
  accounts: z.array(modelProviderAccountSchema),
});
export type ModelProviderAccountsResponse = z.infer<typeof modelProviderAccountsResponseSchema>;

/**
 * A provider's default: one connection (`providerAccountId`: a subscription account or an API
 * key) plus the default API key used whenever a session needs a key. When the default connection
 * is an API key it is also the default API key.
 */
export const modelProviderAccountDefaultSchema = z.strictObject({
  provider: modelProviderIdSchema,
  providerAccountId: modelProviderAccountIdSchema,
  defaultApiKeyAccountId: modelProviderAccountIdSchema.nullable(),
  createdBy: z.string().min(1).nullable(),
  updatedBy: z.string().min(1).nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type ModelProviderAccountDefault = z.infer<typeof modelProviderAccountDefaultSchema>;

export const modelProviderAccountDefaultResponseSchema = z.strictObject({
  default: modelProviderAccountDefaultSchema,
});
export type ModelProviderAccountDefaultResponse = z.infer<
  typeof modelProviderAccountDefaultResponseSchema
>;

/** Set the default connection: any active subscription account or API key of the provider. */
export const modelProviderAccountDefaultRequestSchema = z.strictObject({
  providerAccountId: modelProviderAccountIdSchema,
});

/** Set the provider's default API key. */
export const modelProviderDefaultApiKeyRequestSchema = z.strictObject({
  keyId: modelProviderAccountIdSchema,
});

export const modelProviderAccountDefaultsResponseSchema = z.strictObject({
  defaults: z.array(modelProviderAccountDefaultSchema).max(MODEL_PROVIDERS.length),
});
export type ModelProviderAccountDefaultsResponse = z.infer<
  typeof modelProviderAccountDefaultsResponseSchema
>;

const sessionModelProviderAuthRoutingSchema = {
  selectionSource: z.string().min(1),
} as const;

export const sessionModelProviderAuthSchema = z.discriminatedUnion("authMode", [
  z.strictObject({
    provider: subscriptionProviderIdSchema,
    authMode: z.literal("provider_account"),
    providerAccountId: modelProviderAccountIdSchema,
    ...sessionModelProviderAuthRoutingSchema,
  }),
  z.strictObject({
    provider: subscriptionProviderIdSchema,
    authMode: z.literal("api_key"),
    /** The key bound at creation; absent on legacy rows, which mean the default API key. */
    apiKeyAccountId: modelProviderAccountIdSchema.optional(),
    ...sessionModelProviderAuthRoutingSchema,
  }),
]);
export type SessionModelProviderAuth = z.infer<typeof sessionModelProviderAuthSchema>;

export const sessionModelProviderAuthResponseSchema = z.strictObject({
  providerAuth: z.array(sessionModelProviderAuthSchema).max(SUBSCRIPTION_PROVIDER_IDS.length),
});
export type SessionModelProviderAuthResponse = z.infer<
  typeof sessionModelProviderAuthResponseSchema
>;

export const modelProviderAccountDisplayNameSchema = z.string().trim().min(1).max(100);
const credentialStringSchema = z.string().min(1).max(65_536);
const externalAccountIdSchema = z.string().trim().min(1).max(512);

export const connectOpenAIModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("openai"),
  displayName: modelProviderAccountDisplayNameSchema,
  refreshToken: credentialStringSchema,
  accountId: externalAccountIdSchema,
});
export const connectXaiModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("xai"),
  displayName: modelProviderAccountDisplayNameSchema,
  refreshToken: credentialStringSchema,
});
/** Direct connect with a token minted elsewhere (`claude setup-token` on a workstation). */
export const connectAnthropicModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("anthropic"),
  displayName: modelProviderAccountDisplayNameSchema,
  setupToken: credentialStringSchema,
});
/**
 * Keyless connect: the provider's non-secret fields (the same fields the API-key dialog renders),
 * saved directly with no OAuth.
 */
export const connectGoogleVertexModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("google-vertex"),
  displayName: modelProviderAccountDisplayNameSchema,
  fields: credentialFieldsSchema(keylessSubscriptionFields("google-vertex"), "replace"),
});
export const connectAmazonBedrockModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("amazon-bedrock"),
  displayName: modelProviderAccountDisplayNameSchema,
  fields: credentialFieldsSchema(keylessSubscriptionFields("amazon-bedrock"), "replace"),
});
export const connectModelProviderAccountRequestSchema = z.discriminatedUnion("provider", [
  connectOpenAIModelProviderAccountRequestSchema,
  connectXaiModelProviderAccountRequestSchema,
  connectAnthropicModelProviderAccountRequestSchema,
  connectGoogleVertexModelProviderAccountRequestSchema,
  connectAmazonBedrockModelProviderAccountRequestSchema,
]);
export type ConnectModelProviderAccountRequest = z.infer<
  typeof connectModelProviderAccountRequestSchema
>;

export const reconnectOpenAIModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("openai"),
  refreshToken: credentialStringSchema,
  accountId: externalAccountIdSchema,
});
export const reconnectXaiModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("xai"),
  refreshToken: credentialStringSchema,
});
export const reconnectAnthropicModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("anthropic"),
  setupToken: credentialStringSchema,
});
/** Editing a keyless account replaces its configuration. */
export const reconnectGoogleVertexModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("google-vertex"),
  fields: credentialFieldsSchema(keylessSubscriptionFields("google-vertex"), "replace"),
});
export const reconnectAmazonBedrockModelProviderAccountRequestSchema = z.strictObject({
  provider: z.literal("amazon-bedrock"),
  fields: credentialFieldsSchema(keylessSubscriptionFields("amazon-bedrock"), "replace"),
});
export const reconnectModelProviderAccountRequestSchema = z.discriminatedUnion("provider", [
  reconnectOpenAIModelProviderAccountRequestSchema,
  reconnectXaiModelProviderAccountRequestSchema,
  reconnectAnthropicModelProviderAccountRequestSchema,
  reconnectGoogleVertexModelProviderAccountRequestSchema,
  reconnectAmazonBedrockModelProviderAccountRequestSchema,
]);
export type ReconnectModelProviderAccountRequest = z.infer<
  typeof reconnectModelProviderAccountRequestSchema
>;

export const startProviderDeviceAuthorizationRequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("create"),
    displayName: modelProviderAccountDisplayNameSchema,
  }),
  z.strictObject({
    operation: z.literal("reconnect"),
    providerAccountId: modelProviderAccountIdSchema,
  }),
]);
export type StartProviderDeviceAuthorizationRequest = z.infer<
  typeof startProviderDeviceAuthorizationRequestSchema
>;

export const startProviderDeviceAuthorizationResponseSchema = z.strictObject({
  transactionId: providerDeviceAuthorizationIdSchema,
  provider: subscriptionProviderIdSchema,
  operation: z.enum(["create", "reconnect"]),
  userCode: z.string().min(1).max(128),
  verificationUrl: z.url(),
  expiresAt: z.number().int().positive(),
  expiresInMs: z.number().int().positive(),
  pollIntervalMs: z
    .number()
    .int()
    .min(PROVIDER_DEVICE_AUTHORIZATION_MIN_POLL_INTERVAL_MS)
    .max(PROVIDER_DEVICE_AUTHORIZATION_MAX_POLL_INTERVAL_MS),
});
export type StartProviderDeviceAuthorizationResponse = z.infer<
  typeof startProviderDeviceAuthorizationResponseSchema
>;

const pendingProviderDeviceAuthorizationSchema = z.strictObject({
  status: z.literal("pending"),
  expiresAt: z.number().int().positive(),
  pollIntervalMs: z
    .number()
    .int()
    .min(PROVIDER_DEVICE_AUTHORIZATION_MIN_POLL_INTERVAL_MS)
    .max(PROVIDER_DEVICE_AUTHORIZATION_MAX_POLL_INTERVAL_MS),
  nextPollAt: z.number().int().positive(),
});

const terminalProviderDeviceAuthorizationErrorSchema = z.strictObject({
  status: z.enum(["denied", "expired", "failed", "cancelled", "superseded"]),
  error: z.string().min(1).max(512),
  retryable: z.boolean(),
});

export const providerDeviceAuthorizationStatusResponseSchema = z.discriminatedUnion("status", [
  pendingProviderDeviceAuthorizationSchema,
  z.strictObject({
    status: z.literal("connected"),
    account: modelProviderAccountSchema,
    reconnectedExisting: z.boolean(),
    completedAt: z.number().int().positive(),
  }),
  terminalProviderDeviceAuthorizationErrorSchema,
]);
export type ProviderDeviceAuthorizationStatusResponse = z.infer<
  typeof providerDeviceAuthorizationStatusResponseSchema
>;

// --- Authorization-code connections (Anthropic) ---------------------------

/** Same targets as device authorization: create a named slot, or reconnect one. */
export const startProviderAuthorizationCodeRequestSchema =
  startProviderDeviceAuthorizationRequestSchema;
export type StartProviderAuthorizationCodeRequest = StartProviderDeviceAuthorizationRequest;

export const startProviderAuthorizationCodeResponseSchema = z.strictObject({
  transactionId: providerDeviceAuthorizationIdSchema,
  provider: subscriptionProviderIdSchema,
  operation: z.enum(["create", "reconnect"]),
  /** Where the user grants access; the provider then shows a code to paste back. */
  authorizationUrl: z.url(),
  expiresAt: z.number().int().positive(),
  expiresInMs: z.number().int().positive(),
});
export type StartProviderAuthorizationCodeResponse = z.infer<
  typeof startProviderAuthorizationCodeResponseSchema
>;

/** The code the provider displayed, exactly as the user pasted it (`code` or `code#state`). */
export const completeProviderAuthorizationCodeRequestSchema = z.strictObject({
  code: z.string().trim().min(1).max(4096),
});
export type CompleteProviderAuthorizationCodeRequest = z.infer<
  typeof completeProviderAuthorizationCodeRequestSchema
>;

export const providerAuthorizationCodeStatusResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("pending"),
    expiresAt: z.number().int().positive(),
  }),
  z.strictObject({
    status: z.literal("connected"),
    account: modelProviderAccountSchema,
    reconnectedExisting: z.boolean(),
    completedAt: z.number().int().positive(),
  }),
  terminalProviderDeviceAuthorizationErrorSchema,
]);
export type ProviderAuthorizationCodeStatusResponse = z.infer<
  typeof providerAuthorizationCodeStatusResponseSchema
>;
