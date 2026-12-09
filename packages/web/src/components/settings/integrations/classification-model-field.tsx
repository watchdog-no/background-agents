"use client";

import useSWR from "swr";
import {
  CLASSIFICATION_PROVIDER_IDS,
  checkClassificationModel,
  filterClassificationModelOptions,
  isClassificationProvider,
  type ClassificationConfigurationIssue,
} from "@open-inspect/shared/classification";
import {
  apiKeyCredentialName,
  getModelProvider,
  withIndefiniteArticle,
  type ProviderConnection,
} from "@open-inspect/shared/model-providers";
import {
  getModelDisplayName,
  getModelOptions,
  type ModelCategory,
} from "@open-inspect/shared/models";
import type { IntegrationConfigurationStatus } from "@open-inspect/shared/types/integrations";
import { Badge } from "@/components/ui/badge";
import {
  Combobox,
  FIELD_COMBOBOX_TRIGGER_CLASS,
  type ComboboxGroup,
} from "@/components/ui/combobox";
import { ChevronDownIcon, ModelIcon } from "@/components/ui/icons";
import { ModelProvidersSettingsLink } from "@/components/model-provider-connection-notice";

/**
 * The message of a settings save rejected for its classification model or a provider connection
 * (codes such as `classification_model_required`, `classification_model_unsupported` and
 * `provider_not_connected`), to show inline beside the form, or null for other failures (shown as a
 * toast only). Codes are matched by family so a new one still shows; the control plane writes these
 * messages for an admin, so they are shown as is. `provider_not_connected` also covers the session
 * model's provider; its message names which.
 */
export function settingsSaveValidationError(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const { error, code } = body as { error?: unknown; code?: unknown };
  if (typeof code !== "string") return null;
  if (!code.startsWith("classification_") && !code.startsWith("provider_")) return null;
  return typeof error === "string" && error ? error : null;
}

interface ClassificationSettingsResponse {
  settings?: { defaults?: { classificationModel?: string } } | null;
  status?: IntegrationConfigurationStatus;
}

/**
 * An SWR updater that seeds the cached GET response with just-saved settings before revalidation.
 * It keeps `status` while the classification model is unchanged, so the "Not configured" notice
 * does not flicker, and drops it (unknown, so hidden) when the model changed, so a stale warning
 * does not linger. Revalidation then brings the fresh status.
 */
export function seedSavedSettings<R extends ClassificationSettingsResponse>(
  settings: R["settings"]
): (current: R | undefined) => R {
  return (current) => {
    const unchanged =
      current?.settings?.defaults?.classificationModel === settings?.defaults?.classificationModel;
    return { ...current, settings, status: unchanged ? current?.status : undefined } as R;
  };
}

/** Classification provider models while connection status is unknown: unknown hides nothing. */
function unfilteredClassificationOptions(): ModelCategory[] {
  return getModelOptions()
    .map((category) => ({
      ...category,
      models: category.models.filter((model) => isClassificationProvider(model.provider)),
    }))
    .filter((category) => category.models.length > 0);
}

/**
 * Options the picker offers. Hidden (noop) models are included because the control plane lists noop
 * among the connections only when ENABLE_NOOP_PROVIDER is set, so the filter drops them otherwise.
 */
export function classificationModelOptions(
  providerConnections: readonly ProviderConnection[] | undefined
): ModelCategory[] {
  if (!providerConnections) return unfilteredClassificationOptions();
  return filterClassificationModelOptions(
    getModelOptions({ includeHidden: true }),
    providerConnections
  );
}

function providerDisplayName(id: string): string {
  return getModelProvider(id)?.displayName ?? id;
}

/** Classification providers connected only by a subscription, which classification can't use. */
function subscriptionOnlyClassificationProviders(
  providerConnections: readonly ProviderConnection[]
): string[] {
  return CLASSIFICATION_PROVIDER_IDS.filter((id) => id !== "noop")
    .filter((id) =>
      providerConnections.some((entry) => entry.id === id && entry.subscription && !entry.apiKey)
    )
    .map(providerDisplayName);
}

/**
 * What classification needs from the given providers, grouped by credential noun: "an API key for
 * OpenAI or Anthropic, or a service account for Google Vertex AI".
 */
function classificationCredentialPhrase(ids: readonly string[]): string {
  const byNoun = new Map<string, string[]>();
  for (const id of ids) {
    const noun = apiKeyCredentialName(id);
    byNoun.set(noun, [...(byNoun.get(noun) ?? []), providerDisplayName(id)]);
  }
  return [...byNoun]
    .map(([noun, names]) => `${withIndefiniteArticle(noun)} for ${names.join(" or ")}`)
    .join(", or ");
}

function flaggedModelLabel(model: string, issue: ClassificationConfigurationIssue): string {
  const name = getModelDisplayName(model);
  if (issue.code === "classification_model_unsupported") return `${name} (not supported)`;
  const connection = issue.provider ? providerDisplayName(issue.provider) : "provider";
  const credential = issue.provider ? apiKeyCredentialName(issue.provider) : "API key";
  return `${name} (${connection} ${credential} needed)`;
}

/**
 * The required "Classification model" picker for the Slack and Linear global settings. It offers
 * only models of classification providers connected by API key. A saved model that is no longer
 * usable stays selected and flagged rather than being swapped for another.
 */
export function ClassificationModelField({
  id,
  integrationName,
  purpose,
  value,
  onChange,
  providerConnections,
  loading = false,
  disabled = false,
  error,
}: {
  id: string;
  integrationName: string;
  /** What classification decides for this integration, e.g. "which repository a message targets". */
  purpose: string;
  value: string;
  onChange: (model: string) => void;
  /** Provider connections from GET /model-preferences; undefined while unknown. */
  providerConnections: readonly ProviderConnection[] | undefined;
  loading?: boolean;
  disabled?: boolean;
  /** A save error about this field, shown below it. */
  error?: string | null;
}) {
  const options = classificationModelOptions(providerConnections);
  const optionIds = new Set<string>(
    options.flatMap((category) => category.models.map((m) => m.id))
  );
  const issue =
    value && providerConnections ? checkClassificationModel(value, providerConnections) : null;
  // A saved value missing from the options: unusable (flagged) or a retired id that still resolves.
  const showSavedItem = value !== "" && !optionIds.has(value);
  const noneSelectable = providerConnections !== undefined && options.length === 0;
  const connectionsUnknown = !loading && providerConnections === undefined;
  const subscriptionOnly = providerConnections
    ? subscriptionOnlyClassificationProviders(providerConnections)
    : [];
  const labelId = `${id}-label`;
  const helpId = `${id}-help`;
  const modelGroups: ComboboxGroup[] = options.map((category) => ({
    category: category.category,
    options: category.models.map((option) => ({
      value: option.id,
      label: option.name,
      description: option.description,
    })),
  }));
  const items: ComboboxGroup[] =
    showSavedItem && issue === null
      ? [
          {
            category: "Saved",
            options: [{ value, label: getModelDisplayName(value) }],
          },
          ...modelGroups,
        ]
      : modelGroups;
  const triggerLabel = value
    ? issue
      ? flaggedModelLabel(value, issue)
      : getModelDisplayName(value)
    : "Choose a classification model";

  return (
    <div className="mb-4">
      <label id={labelId} htmlFor={id} className="block text-sm font-medium text-foreground mb-2">
        Classification model
      </label>
      <p id={helpId} className="text-xs text-muted-foreground mb-2">
        Required. {integrationName} uses this model to decide {purpose}. It calls the
        provider&apos;s API with a stored credential, so subscriptions can&apos;t be used for
        classification.
      </p>
      <Combobox
        id={id}
        labelId={labelId}
        triggerAsCombobox
        describedBy={helpId}
        invalid={!value || issue !== null || Boolean(error)}
        value={value}
        onChange={onChange}
        items={items}
        disabled={disabled || loading || (noneSelectable && !value)}
        dropdownWidth="w-full max-w-sm"
        triggerClassName={`${FIELD_COMBOBOX_TRIGGER_CLASS} gap-2`}
        prependContent={
          showSavedItem && issue !== null
            ? () => (
                <div
                  role="option"
                  aria-selected="true"
                  aria-disabled="true"
                  className="w-full flex items-center justify-between px-3 py-2 text-sm text-muted-foreground opacity-60 cursor-not-allowed border-b border-border-muted mb-1"
                >
                  <span className="truncate">{flaggedModelLabel(value, issue)}</span>
                </div>
              )
            : undefined
        }
      >
        <span className="flex items-center gap-1.5 min-w-0 flex-1 text-left">
          <ModelIcon className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <span className={`truncate ${value ? "text-foreground" : "text-muted-foreground"}`}>
            {triggerLabel}
          </span>
        </span>
        <ChevronDownIcon className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
      </Combobox>

      {noneSelectable && (
        <p role="status" className="text-xs text-destructive mt-2">
          No model can be used for classification. Classification needs{" "}
          {classificationCredentialPhrase(CLASSIFICATION_PROVIDER_IDS.filter((p) => p !== "noop"))};
          connect one under <ModelProvidersSettingsLink />.
        </p>
      )}
      {!noneSelectable && subscriptionOnly.length > 0 && (
        <p className="text-xs text-muted-foreground mt-2">
          {subscriptionOnly.join(", ")} {subscriptionOnly.length > 1 ? "are" : "is"} connected by
          subscription only, so {subscriptionOnly.length > 1 ? "their" : "its"} models are not
          offered. Classification needs a stored API key or service account; connect one under{" "}
          <ModelProvidersSettingsLink />.
        </p>
      )}
      {connectionsUnknown && (
        <p className="text-xs text-muted-foreground mt-2">
          Connection status is unavailable, so the list is not filtered. Saving checks the model.
        </p>
      )}
      {issue && (
        <p role="status" className="text-xs text-warning mt-2">
          {issue.message} Until then {integrationName} cannot pick a target automatically and asks
          the user instead.
        </p>
      )}
      {!value && !noneSelectable && (
        <p className="text-xs text-destructive mt-2">
          Choose a classification model to save these settings.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive mt-2">
          {error}
        </p>
      )}
    </div>
  );
}

interface IntegrationStatusResponse {
  status?: IntegrationConfigurationStatus;
}

/** Whether to warn: the status is known, the bot is deployed (D13), and it is not configured. */
export function showNotConfigured(
  status: IntegrationConfigurationStatus | undefined
): status is IntegrationConfigurationStatus {
  return status !== undefined && status.botDeployed && !status.configured;
}

/** A "Not configured" badge for an integration list row; renders nothing unless needed. */
export function IntegrationNotConfiguredBadge({
  status,
}: {
  status: IntegrationConfigurationStatus | undefined;
}) {
  if (!showNotConfigured(status)) return null;
  return (
    <Badge
      className="bg-warning-muted text-warning border border-warning/20"
      title={status.issues.map((issue) => issue.message).join(" ")}
    >
      Not configured
    </Badge>
  );
}

/** The list row badge, reading the status from the integration's GET (one SWR fetch per row). */
export function IntegrationStatusBadge({ settingsKey }: { settingsKey: string }) {
  const { data } = useSWR<IntegrationStatusResponse>(settingsKey);
  return <IntegrationNotConfiguredBadge status={data?.status} />;
}

/** Issue codes fixed by the Classification model picker on this page. */
const PAGE_FIXED_ISSUE_CODES = new Set([
  "classification_not_configured",
  "classification_model_unsupported",
]);

/**
 * Where to fix an issue. Codes fixed on this page point to the picker; any other code, including
 * ones this web build doesn't know yet, concerns a provider connection or key, so it points to
 * Model Providers. The backend message is always shown as is.
 */
function issueRemedy(code: string) {
  if (PAGE_FIXED_ISSUE_CODES.has(code)) return <>Fix it under Classification model below.</>;
  return (
    <>
      Manage provider keys under <ModelProvidersSettingsLink />.
    </>
  );
}

/** The integration page notice listing why the integration is not configured. */
export function IntegrationNotConfiguredNotice({
  status,
}: {
  status: IntegrationConfigurationStatus | undefined;
}) {
  if (!showNotConfigured(status)) return null;
  return (
    <div
      role="status"
      aria-label="Not configured"
      className="mb-6 rounded-sm border border-warning/20 bg-warning-muted px-4 py-3 text-sm text-warning"
    >
      <p className="font-medium">Not configured</p>
      {status.issues.map((issue, index) => (
        <p key={`${issue.code}-${index}`} className="mt-1">
          {issue.message} {issueRemedy(issue.code)}
        </p>
      ))}
    </div>
  );
}
