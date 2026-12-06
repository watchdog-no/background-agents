import type {
  ApiKeyFieldValue,
  ModelProviderDefinition,
} from "@open-inspect/shared/model-providers";
import { parseServiceAccountJson } from "../auth/google-service-account";

const SERVICE_ACCOUNT_EMAIL_SUFFIX = /\.iam\.gserviceaccount\.com$/;

/** Leaves room under the display-name limit for a de-dup suffix such as " 12". */
const MAX_DERIVED_NAME_CHARS = 90;

export interface ApiKeyDescription {
  /** Display name for a key saved without one; undefined means the generic "API key" naming. */
  defaultName?: string;
  /** Public key id per secret field name; only for secrets that declare an `identity`. */
  keyIds: Record<string, string>;
  /** Owning GCP project per secret field name, only when `project_id` is a valid project id. */
  projectIds: Record<string, string>;
}

/** GCP project id rule. */
const GCP_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

/**
 * The non-secret identity of a key's structured secrets, computed from the decrypted fields.
 * Only a service account's `client_email` (as the name) and `private_key_id` leave the JSON.
 */
export function describeApiKeyFields(
  provider: ModelProviderDefinition,
  fields: Record<string, ApiKeyFieldValue>
): ApiKeyDescription {
  const description: ApiKeyDescription = { keyIds: {}, projectIds: {} };
  for (const field of provider.apiKey?.fields ?? []) {
    if (field.type !== "secret" || field.identity !== "google-service-account") continue;
    const value = fields[field.name];
    if (typeof value !== "string") continue;
    const parsed = parseServiceAccountJson(value);
    if (!parsed.ok) continue;
    description.defaultName ??= parsed.key.clientEmail
      .replace(SERVICE_ACCOUNT_EMAIL_SUFFIX, "")
      .slice(0, MAX_DERIVED_NAME_CHARS);
    if (parsed.key.projectId && GCP_PROJECT_ID.test(parsed.key.projectId)) {
      description.projectIds[field.name] = parsed.key.projectId;
    }
    if (parsed.key.privateKeyId) description.keyIds[field.name] = parsed.key.privateKeyId;
  }
  return description;
}
