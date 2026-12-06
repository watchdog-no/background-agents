import type { ApiKeyFieldValue, CredentialField } from "@open-inspect/shared/model-providers";

/**
 * Sandbox env vars for a stored credential's fields, by each field's `envVar`.
 *
 * - strings (secret, text, select) are injected as is; an unset select with a default falls back to
 *   the default, so a Vertex location is always explicit (the provider's own default differs);
 * - a `keyValueList` is injected as its JSON encoding, only when it has entries;
 * - fields without an `envVar` are read by the runtime config builder, not the env.
 */
export function credentialFieldsToEnv(
  fields: readonly CredentialField[],
  values: Readonly<Record<string, ApiKeyFieldValue>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const field of fields) {
    if (!field.envVar) continue;
    const value = values[field.name];
    if (field.type === "keyValueList") {
      if (typeof value === "object" && value !== null && Object.keys(value).length > 0) {
        env[field.envVar] = JSON.stringify(value);
      }
    } else if (typeof value === "string" && value !== "") {
      env[field.envVar] = value;
    } else if (field.type === "select" && field.default && value === undefined) {
      env[field.envVar] = field.default;
    }
  }
  return env;
}
