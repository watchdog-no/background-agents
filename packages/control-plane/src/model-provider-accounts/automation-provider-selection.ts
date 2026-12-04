import {
  modelProviderSelectionsSchema,
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderSelections,
} from "@open-inspect/shared/types/provider-accounts";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SqlDatabase } from "../db/sql-database";
import { apiKeyExists } from "../db/provider-api-keys";
import { ProviderAccountSelectionPolicy } from "./selection-policy";

export class AutomationProviderSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationProviderSelectionError";
  }
}

export async function parseAndValidateAutomationProviderSelections(
  db: SqlDatabase,
  value: unknown
): Promise<ModelProviderSelections> {
  const parsed = modelProviderSelectionsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = ["providerSelections", ...(issue?.path ?? [])].join(".");
    throw new AutomationProviderSelectionError(`${path}: ${issue?.message ?? "invalid"}`);
  }

  const policy = new ProviderAccountSelectionPolicy(
    new ModelProviderAccountStore(db),
    modelProviderAccountAdapterRegistry,
    { exists: (provider, keyId) => apiKeyExists(db, provider, keyId) }
  );
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = parsed.data[provider];
    if (!selection) continue;
    if (selection.mode === "api_key") {
      if (selection.accountId) {
        await policy.validateApiKeyUse({ provider }, selection.accountId, "Selected");
      }
      continue;
    }
    await policy.validateSelection(provider, selection.accountId);
  }
  return parsed.data;
}
