import {
  MODEL_PROVIDERS,
  connectedProviderIds,
  type ModelProviderConnectionStatus,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { isNoopProviderEnabled } from "@open-inspect/shared/models";
import type { SqlDatabase } from "../db/sql-database";

interface ConnectionStatusEnv {
  ENABLE_NOOP_PROVIDER?: string;
}

/**
 * Read-only connection status for every catalog provider.
 *
 * Subscription accounts and global secrets are workspace-wide (neither table
 * has an owner or team scope), so the status is the same for every caller. An
 * account counts only while it is `active` and not archived; `disabled` and
 * `reconnect_required` accounts cannot serve a request. API keys are detected
 * by secret name only, and no secret value is read or decrypted.
 */
export async function getModelProviderConnectionStatuses(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ModelProviderConnectionStatus[]> {
  const [accountRows, secretRows] = await Promise.all([
    db
      .prepare(
        `SELECT provider, COUNT(*) AS accounts FROM model_provider_accounts
         WHERE status = 'active' AND archived_at IS NULL
         GROUP BY provider`
      )
      .all<{ provider: string; accounts: number }>(),
    db.prepare("SELECT key FROM global_secrets").all<{ key: string }>(),
  ]);

  const activeAccounts = new Map(accountRows.results.map((row) => [row.provider, row.accounts]));
  const secretNames = new Set(secretRows.results.map((row) => row.key));
  const noopEnabled = isNoopProviderEnabled(env);

  return MODEL_PROVIDERS.filter((provider) => noopEnabled || provider.id !== "noop").map(
    (provider): ModelProviderConnectionStatus => {
      const accounts = activeAccounts.get(provider.id) ?? 0;
      return {
        id: provider.id,
        subscription: "subscription" in provider ? { connected: accounts > 0, accounts } : null,
        apiKey:
          "apiKey" in provider
            ? {
                configured: provider.apiKey.fields.some(
                  (field) => !field.optional && field.envVar && secretNames.has(field.envVar)
                ),
              }
            : null,
      };
    }
  );
}

export async function getConnectedProviderIds(
  db: SqlDatabase,
  env: ConnectionStatusEnv
): Promise<ModelProviderId[]> {
  return connectedProviderIds(await getModelProviderConnectionStatuses(db, env));
}
