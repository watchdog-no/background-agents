import { z } from "zod";
import {
  credentialFieldsSchema,
  type ApiKeyFieldValue,
} from "@open-inspect/shared/model-providers";
import {
  connectGoogleVertexModelProviderAccountRequestSchema,
  keylessSubscriptionFields,
  reconnectGoogleVertexModelProviderAccountRequestSchema,
} from "@open-inspect/shared/types/provider-accounts";
import {
  DEFAULT_PROVIDER_REFRESH_BUFFER_MS,
  ProviderCredentialError,
  ProviderRefreshError,
  type ModelProviderAccountAdapter,
  type ProviderConnectionResult,
  type ProviderRefreshResult,
} from "./model-provider-account-adapters";
import { checkVertexConfigFields } from "./google-vertex";

/**
 * Keyless Google Vertex AI ("Application Default Credentials"). There is no OAuth and no secret:
 * the stored credential is the non-secret configuration (project, location, labels) and the
 * sandbox environment supplies its own Google credentials. So the account is saved directly,
 * never refreshed, never verified, and the sandbox receives only the configuration, as env vars.
 *
 * Credential schema v1: the validated fields, empty optional values dropped.
 */
const credentialSchema = z.object({
  kind: z.literal("application_default_credentials"),
  fields: credentialFieldsSchema(keylessSubscriptionFields("google-vertex"), "replace"),
});
const connectInputSchema = z.union([
  connectGoogleVertexModelProviderAccountRequestSchema,
  reconnectGoogleVertexModelProviderAccountRequestSchema,
]);

export type GoogleVertexProviderCredential = z.infer<typeof credentialSchema>;
export type GoogleVertexProviderConnectInput = z.infer<typeof connectInputSchema>;

/** Drop `""` values ("clear this optional field") so a cleared field reads as unset. */
function withoutEmptyValues(
  fields: Record<string, ApiKeyFieldValue>
): Record<string, ApiKeyFieldValue> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ""));
}

export class GoogleVertexModelProviderAccountAdapter implements ModelProviderAccountAdapter<
  GoogleVertexProviderCredential,
  GoogleVertexProviderConnectInput
> {
  readonly provider = "google-vertex" as const;
  readonly credentialSchemaVersion = 1;
  readonly refreshBufferMs = DEFAULT_PROVIDER_REFRESH_BUFFER_MS;
  /** Nothing to call from a Worker: there are no credentials here to check. */
  readonly supportsVerification = false;
  /** No token ever reaches the sandbox from the control plane. */
  readonly runtimeCredentialKind = "none" as const;

  parseConnectInput(input: unknown): GoogleVertexProviderConnectInput {
    return connectInputSchema.parse(input);
  }

  async connect(
    input: GoogleVertexProviderConnectInput
  ): Promise<ProviderConnectionResult<GoogleVertexProviderCredential>> {
    const invalid = checkVertexConfigFields(input.fields);
    if (invalid) throw new ProviderCredentialError(invalid);
    return {
      credential: {
        kind: "application_default_credentials",
        fields: withoutEmptyValues(input.fields),
      },
    };
  }

  parseCredential(payload: unknown, schemaVersion: number): GoogleVertexProviderCredential {
    if (schemaVersion !== this.credentialSchemaVersion) {
      throw new ProviderCredentialError(
        `Unsupported Google Vertex AI credential schema version: ${schemaVersion}`
      );
    }
    const result = credentialSchema.safeParse(payload);
    if (!result.success) {
      throw new ProviderCredentialError("Invalid Google Vertex AI provider credential");
    }
    return result.data;
  }

  /** There is no token to refresh; the broker never reaches this for a keyless provider. */
  async refresh(
    _credential: GoogleVertexProviderCredential,
    _now?: number
  ): Promise<ProviderRefreshResult<GoogleVertexProviderCredential>> {
    throw new ProviderRefreshError(
      "Google Vertex AI keyless access has no token to refresh",
      "unauthorized"
    );
  }

  cachedAccess(_credential: GoogleVertexProviderCredential) {
    return null;
  }

  validateReconnectInputIdentity(): void {}

  runtimeMetadata(): Record<string, string> {
    return {};
  }

  validateExternalIdentity(): void {}

  /** The configuration, for the settings page and for env injection. Holds no secret. */
  publicConfig(credential: GoogleVertexProviderCredential): Record<string, ApiKeyFieldValue> {
    return credential.fields;
  }
}
