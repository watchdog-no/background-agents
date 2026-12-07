import { z } from "zod";
import {
  credentialFieldsSchema,
  type ApiKeyFieldValue,
} from "@open-inspect/shared/model-providers";
import {
  connectAmazonBedrockModelProviderAccountRequestSchema,
  keylessSubscriptionFields,
  reconnectAmazonBedrockModelProviderAccountRequestSchema,
} from "@open-inspect/shared/types/provider-accounts";
import {
  DEFAULT_PROVIDER_REFRESH_BUFFER_MS,
  ProviderCredentialError,
  ProviderRefreshError,
  type ModelProviderAccountAdapter,
  type ProviderConnectionResult,
  type ProviderRefreshResult,
} from "./model-provider-account-adapters";
import { checkBedrockConfigFields } from "./amazon-bedrock";

/**
 * Keyless Amazon Bedrock ("AWS default credentials"). There is no OAuth and no secret: the stored
 * credential is the region and the sandbox environment supplies its own AWS credentials through
 * the default chain. So the account is saved directly, never refreshed, never verified, and the
 * sandbox receives only the region.
 *
 * Credential schema v1: the validated fields, empty optional values dropped.
 */
const credentialSchema = z.object({
  kind: z.literal("aws_default_credentials"),
  fields: credentialFieldsSchema(keylessSubscriptionFields("amazon-bedrock"), "replace"),
});
const connectInputSchema = z.union([
  connectAmazonBedrockModelProviderAccountRequestSchema,
  reconnectAmazonBedrockModelProviderAccountRequestSchema,
]);

export type AmazonBedrockProviderCredential = z.infer<typeof credentialSchema>;
export type AmazonBedrockProviderConnectInput = z.infer<typeof connectInputSchema>;

function withoutEmptyValues(
  fields: Record<string, ApiKeyFieldValue>
): Record<string, ApiKeyFieldValue> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""));
}

export class AmazonBedrockModelProviderAccountAdapter implements ModelProviderAccountAdapter<
  AmazonBedrockProviderCredential,
  AmazonBedrockProviderConnectInput
> {
  readonly provider = "amazon-bedrock" as const;
  readonly credentialSchemaVersion = 1;
  readonly refreshBufferMs = DEFAULT_PROVIDER_REFRESH_BUFFER_MS;
  /** There are no credentials here to check. */
  readonly supportsVerification = false;
  /** No token ever reaches the sandbox from the control plane. */
  readonly runtimeCredentialKind = "none" as const;

  parseConnectInput(input: unknown): AmazonBedrockProviderConnectInput {
    return connectInputSchema.parse(input);
  }

  async connect(
    input: AmazonBedrockProviderConnectInput
  ): Promise<ProviderConnectionResult<AmazonBedrockProviderCredential>> {
    const invalid = checkBedrockConfigFields(input.fields);
    if (invalid) throw new ProviderCredentialError(invalid);
    return {
      credential: { kind: "aws_default_credentials", fields: withoutEmptyValues(input.fields) },
    };
  }

  parseCredential(payload: unknown, schemaVersion: number): AmazonBedrockProviderCredential {
    if (schemaVersion !== this.credentialSchemaVersion) {
      throw new ProviderCredentialError(
        `Unsupported Amazon Bedrock credential schema version: ${schemaVersion}`
      );
    }
    const result = credentialSchema.safeParse(payload);
    if (!result.success) {
      throw new ProviderCredentialError("Invalid Amazon Bedrock provider credential");
    }
    return result.data;
  }

  /** There is no token to refresh; the broker never reaches this for a keyless provider. */
  async refresh(
    _credential: AmazonBedrockProviderCredential,
    _now?: number
  ): Promise<ProviderRefreshResult<AmazonBedrockProviderCredential>> {
    throw new ProviderRefreshError(
      "Amazon Bedrock keyless access has no token to refresh",
      "unauthorized"
    );
  }

  cachedAccess(_credential: AmazonBedrockProviderCredential) {
    return null;
  }

  validateReconnectInputIdentity(): void {}

  runtimeMetadata(): Record<string, string> {
    return {};
  }

  validateExternalIdentity(): void {}

  /** The configuration, for the settings page and for env injection. Holds no secret. */
  publicConfig(credential: AmazonBedrockProviderCredential): Record<string, ApiKeyFieldValue> {
    return credential.fields;
  }
}
