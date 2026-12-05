import {
  modelProviderSelectionsSchema,
  SUBSCRIPTION_PROVIDER_DISPLAY_METADATA,
  SUBSCRIPTION_PROVIDER_IDS,
  type ModelProviderSelections,
  type ProviderAuthSelection,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import {
  getHarnessCapabilities,
  getHarnessLabel,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import { modelProviderAccountAdapterRegistry } from "../auth/model-provider-account-default-adapters";
import { ModelProviderAccountStore } from "../db/model-provider-accounts";
import type { SqlDatabase } from "../db/sql-database";
import { providerApiKeyLookup } from "../db/provider-api-keys";
import {
  ProviderAccountSelectionPolicy,
  ProviderAccountSelectionPolicyError,
} from "./selection-policy";

/** A saved provider selection (automation or integration) that is malformed or cannot run. */
export class ProviderSelectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderSelectionError";
  }
}

/**
 * Parse saved per-provider auth selections and check that every pinned connection exists and is
 * usable now. A removed, archived or disabled account or key is rejected (the policy throws
 * `ProviderAccountSelectionPolicyError`), never swapped for the provider default. Shared by
 * automations and integration settings so both accept exactly the same selections.
 */
export async function parseAndValidateProviderSelections(
  db: SqlDatabase,
  value: unknown
): Promise<ModelProviderSelections> {
  const parsed = modelProviderSelectionsSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = ["providerSelections", ...(issue?.path ?? [])].join(".");
    throw new ProviderSelectionError(`${path}: ${issue?.message ?? "invalid"}`);
  }

  const policy = selectionPolicy(db);
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = parsed.data[provider];
    if (selection) await validateSelection(policy, provider, selection);
  }
  return parsed.data;
}

function selectionPolicy(db: SqlDatabase): ProviderAccountSelectionPolicy {
  return new ProviderAccountSelectionPolicy(
    new ModelProviderAccountStore(db),
    modelProviderAccountAdapterRegistry,
    providerApiKeyLookup(db)
  );
}

async function validateSelection(
  policy: ProviderAccountSelectionPolicy,
  provider: SubscriptionProviderId,
  selection: ProviderAuthSelection
): Promise<void> {
  if (selection.mode === "api_key") {
    if (selection.accountId) {
      await policy.validateApiKeyUse({ provider }, selection.accountId, "Selected");
    } else {
      await policy.validateKeylessApiKeyUse({ provider }, "Selected");
    }
    return;
  }
  await policy.validateSelection(provider, selection.accountId);
}

/**
 * The saved integration pins one bot session runs with. The pin for the provider of the session's
 * model must be usable now: a removed, archived or disabled connection throws
 * `ProviderAccountSelectionPolicyError`, so the session is refused instead of running on another
 * connection. A pin for any other provider that is no longer usable is dropped and reported in
 * `dropped`: that provider resolves to its default if the session later switches to one of its
 * models, and a stale pin for a provider the session does not run never blocks it.
 */
export async function selectSessionProviderSelections(
  db: SqlDatabase,
  selections: ModelProviderSelections,
  modelProvider: string | undefined
): Promise<{ selections: ModelProviderSelections; dropped: SubscriptionProviderId[] }> {
  const policy = selectionPolicy(db);
  const kept: ModelProviderSelections = {};
  const dropped: SubscriptionProviderId[] = [];
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = selections[provider];
    if (!selection) continue;
    try {
      await validateSelection(policy, provider, selection);
    } catch (e) {
      if (provider === modelProvider || !(e instanceof ProviderAccountSelectionPolicyError))
        throw e;
      dropped.push(provider);
      continue;
    }
    kept[provider] = selection;
  }
  return { selections: kept, dropped };
}

/**
 * A session's own explicit selection for its model's provider must give it a credential. A
 * keyless API-key selection runs on the provider's stored API key, so with none stored every turn
 * would fail at launch: it is refused now (`ProviderAccountSelectionPolicyError`). Selections for
 * other providers are not checked here, since they matter only if the session switches models.
 */
export async function assertModelProviderSelectionUsable(
  db: SqlDatabase,
  selections: ModelProviderSelections,
  modelProvider: string | undefined
): Promise<void> {
  const provider = SUBSCRIPTION_PROVIDER_IDS.find((id) => id === modelProvider);
  const selection = provider ? selections[provider] : undefined;
  if (provider && selection?.mode === "api_key" && !selection.accountId) {
    await selectionPolicy(db).validateKeylessApiKeyUse({ provider }, "Selected");
  }
}

/**
 * Reject a selection whose auth mode the harness cannot use for a provider it runs (a Claude
 * subscription account on OpenCode): saved, it would fail every session started with it. A
 * selection for a provider the harness does not run at all is left alone; it cannot be reached.
 */
export function assertProviderSelectionsFitHarness(
  harness: HarnessId,
  selections: ModelProviderSelections
): void {
  const providerAuth = getHarnessCapabilities(harness).providerAuth;
  for (const provider of SUBSCRIPTION_PROVIDER_IDS) {
    const selection = selections[provider];
    const modes = providerAuth[provider];
    if (!selection || modes === undefined || modes.includes(selection.mode)) continue;
    const { displayName, subscriptionName } = SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider];
    throw new ProviderSelectionError(
      selection.mode === "provider_account"
        ? `The ${getHarnessLabel(harness)} harness cannot use a connected ${subscriptionName} account; choose an ${displayName} API key or the default.`
        : `The ${getHarnessLabel(harness)} harness cannot use an ${displayName} API key.`
    );
  }
}
