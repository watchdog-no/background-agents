"use client";

import type {
  ModelProviderAccount,
  ModelProviderAccountDefault,
  ProviderAuthSelection,
  SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { SUBSCRIPTION_PROVIDER_DISPLAY_METADATA } from "@open-inspect/shared/types/provider-accounts";
import {
  HARNESS_IDS,
  getHarnessLabel,
  harnessSupportsProviderAuth,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  apiKeyCredentialName,
  formatSecretFingerprint,
  getModelProvider,
  type ModelProviderApiKeyStatus,
  type ModelProviderConnectionStatus,
} from "@open-inspect/shared/model-providers";
import { credentialLabel } from "@/lib/credential-copy";
import { Label } from "@/components/ui/label";
import { SubscriptionProviderIcon } from "@/components/subscription-provider-icon";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const POLICY = "policy"; // Only when the default connection cannot be identified.
const UNKNOWN_DEFAULT = "default"; // Follows a default connection the caller cannot read.
const UNKNOWN_DEFAULT_LABEL = "Default connection";
const DEFAULT_MARKER = "Default";
const API_KEY = "api_key"; // The default API key, when the stored keys are not listed.
const ACCOUNT_PREFIX = "account:";
const KEY_PREFIX = "key:";

const DEFAULT_VARIANT = "select";
const DEFAULT_DISABLED = false;
const DEFAULT_HIDE_UNUSABLE = false;

type ApiKeyStatus = NonNullable<ModelProviderConnectionStatus["apiKey"]>;

/** How one stored API key is named: its display name plus its fingerprint, when it has one. */
export function apiKeyLabel(
  provider: SubscriptionProviderId,
  key: Pick<ModelProviderApiKeyStatus, "displayName" | "fields">
): string {
  const fingerprint = getModelProvider(provider)
    ?.apiKey?.fields.map((field) => formatSecretFingerprint(key.fields[field.name]))
    .find(Boolean);
  const name = key.displayName || credentialLabel(provider);
  return fingerprint ? `${name} (${fingerprint})` : name;
}

export function ProviderAuthControls({
  provider,
  accounts,
  defaultValue,
  value,
  onChange,
  variant = DEFAULT_VARIANT,
  disabled = DEFAULT_DISABLED,
  harness,
  apiKey,
  hideUnusable = DEFAULT_HIDE_UNUSABLE,
  accountsKnown = true,
  defaultKnown = true,
  id = `provider-auth-${provider}`,
  helpText,
}: {
  provider: SubscriptionProviderId;
  accounts: ModelProviderAccount[];
  defaultValue?: ModelProviderAccountDefault;
  /** An explicit selection; undefined follows the provider's default connection. */
  value?: ProviderAuthSelection;
  onChange: (value: ProviderAuthSelection | undefined) => void;
  variant?: "select" | "menu";
  disabled?: boolean;
  /** Harness the selection is for; a harness that cannot select an account for this provider lists them disabled. */
  harness?: HarnessId;
  /** The provider's API key status from GET /model-providers; omit while it is unknown. */
  apiKey?: ApiKeyStatus | null;
  /**
   * Lists only connections that can be chosen: accounts the harness cannot use and an API key
   * that is not connected are left out instead of shown disabled. The current selection is
   * always listed, so a pin that is no longer usable still shows.
   */
  hideUnusable?: boolean;
  /**
   * False when the caller may not read the account list (no `provider_accounts.read`): an account
   * pin is then shown as "Pinned account" rather than "Unavailable account", since it may be fine.
   */
  accountsKnown?: boolean;
  /**
   * False when the caller cannot read the provider's default connection (no
   * `provider_accounts.read`, or the read failed). No connection is then labeled Default: a
   * separate "Default connection" option follows the default, and every other option pins.
   */
  defaultKnown?: boolean;
  /** The select's element ID; set it when one page renders the picker more than once. */
  id?: string;
  /** Replaces the note under the select (select variant), for a picker with a narrower use. */
  helpText?: string;
}) {
  const accountsSelectable =
    harness === undefined || harnessSupportsProviderAuth(harness, provider, "provider_account");
  const connected = accounts.filter(
    (account) => account.provider === provider && account.status === "active" && !account.archivedAt
  );
  const needsLabel = HARNESS_IDS.filter((id) =>
    harnessSupportsProviderAuth(id, provider, "provider_account")
  )
    .map(getHarnessLabel)
    .join(" or ");
  const accountOptionValue = (account: ModelProviderAccount) => `${ACCOUNT_PREFIX}${account.id}`;
  const accountLabel = (account: ModelProviderAccount) =>
    accountsSelectable
      ? account.displayName
      : `${account.displayName} (${needsLabel ? `needs ${needsLabel}` : "not supported"})`;
  const credential = apiKeyCredentialName(provider);
  const credentialName = credentialLabel(provider);
  const apiKeyUnavailable = apiKey !== undefined && !apiKey?.configured;
  // Each stored key is one option. Without a key list (status unknown, or a caller that may not
  // read keys) a single option stands for the default API key.
  const keys = (apiKey?.keys ?? []).filter((key) => !key.unreadable);
  const keysListed = keys.length > 0;
  const keyOptionValue = (key: { id: string }) => `${KEY_PREFIX}${key.id}`;
  const defaultKey = keys.find((key) => key.isDefault) ?? keys[0];
  const defaultKeyOption = defaultKey ? keyOptionValue(defaultKey) : API_KEY;

  // The connection used when nothing is pinned: the default connection when this harness can use
  // it (a key always can), else the default API key.
  const defaultKeyOfConnection = keys.find((key) => key.id === defaultValue?.providerAccountId);
  const defaultAccount =
    accountsSelectable && !defaultKeyOfConnection
      ? connected.find((account) => account.id === defaultValue?.providerAccountId)
      : undefined;
  const defaultOption = !defaultKnown
    ? UNKNOWN_DEFAULT
    : defaultKeyOfConnection
      ? keyOptionValue(defaultKeyOfConnection)
      : defaultAccount
        ? accountOptionValue(defaultAccount)
        : defaultValue && accountsSelectable
          ? undefined // the default account is not usable: unidentified
          : defaultKeyOption;

  const explicitKey =
    value?.mode === "api_key" && value.accountId
      ? keys.find((key) => key.id === value.accountId)
      : undefined;
  const missingKeyId =
    value?.mode === "api_key" && value.accountId && keysListed && !explicitKey
      ? value.accountId
      : undefined;
  const explicitOption = value
    ? value.mode === "api_key"
      ? explicitKey
        ? keyOptionValue(explicitKey)
        : missingKeyId
          ? `${KEY_PREFIX}${missingKeyId}`
          : defaultKeyOption
      : `${ACCOUNT_PREFIX}${value.accountId}`
    : undefined;
  const selected = explicitOption ?? defaultOption ?? POLICY;
  const missingAccountId =
    value?.mode === "provider_account" &&
    !connected.some((account) => account.id === value.accountId)
      ? value.accountId
      : undefined;
  const missingAccountLabel = accountsKnown ? "Unavailable account" : "Pinned account";
  const withDefault = (option: string, label: string) =>
    option === defaultOption ? `${label} · ${DEFAULT_MARKER}` : label;
  const optionLabel = (option: string): string => {
    if (option === POLICY) return `Unavailable account · ${DEFAULT_MARKER}`;
    if (option === UNKNOWN_DEFAULT) return UNKNOWN_DEFAULT_LABEL;
    if (option === API_KEY) {
      return withDefault(
        option,
        apiKeyUnavailable ? `${credentialName} (not connected)` : credentialName
      );
    }
    if (option.startsWith(KEY_PREFIX)) {
      const key = keys.find((item) => keyOptionValue(item) === option);
      return withDefault(option, key ? apiKeyLabel(provider, key) : `Unavailable ${credential}`);
    }
    const account = connected.find((item) => accountOptionValue(item) === option);
    return withDefault(option, account ? accountLabel(account) : missingAccountLabel);
  };
  const triggerSelectionLabel = optionLabel(selected);
  const onlyApiKeyNote =
    !accountsSelectable && connected.length > 0
      ? `Connected accounts need ${needsLabel || "another harness"}; only the ${credential} can be used here.`
      : undefined;
  const providerName = SUBSCRIPTION_PROVIDER_DISPLAY_METADATA[provider].displayName;
  const handleChange = (next: string) => {
    if (disabled) return;
    // Choosing the default connection follows the default instead of pinning it.
    if (next === POLICY || next === defaultOption) onChange(undefined);
    else if (next === API_KEY) onChange({ mode: "api_key" });
    else if (next.startsWith(KEY_PREFIX)) {
      onChange({ mode: "api_key", accountId: next.slice(KEY_PREFIX.length) });
    } else onChange({ mode: "provider_account", accountId: next.slice(ACCOUNT_PREFIX.length) });
  };
  const allOptions: { value: string; label: string; title?: string; disabled: boolean }[] = [
    ...(selected === POLICY ? [{ value: POLICY, label: optionLabel(POLICY), disabled: true }] : []),
    ...(defaultKnown
      ? []
      : [{ value: UNKNOWN_DEFAULT, label: UNKNOWN_DEFAULT_LABEL, disabled: false }]),
    ...(missingKeyId
      ? [
          {
            value: `${KEY_PREFIX}${missingKeyId}`,
            label: `Unavailable ${credential}`,
            disabled: true,
          },
        ]
      : []),
    ...(missingAccountId
      ? [
          {
            value: `${ACCOUNT_PREFIX}${missingAccountId}`,
            label: missingAccountLabel,
            disabled: true,
          },
        ]
      : []),
    ...connected.map((account) => ({
      value: accountOptionValue(account),
      label: optionLabel(accountOptionValue(account)),
      title: account.externalAccountId ?? undefined,
      disabled: !accountsSelectable,
    })),
    ...(keysListed
      ? keys.map((key) => ({
          value: keyOptionValue(key),
          label: optionLabel(keyOptionValue(key)),
          disabled: false,
        }))
      : [{ value: API_KEY, label: optionLabel(API_KEY), disabled: apiKeyUnavailable }]),
  ];
  const options = hideUnusable
    ? allOptions.filter((option) => !option.disabled || option.value === selected)
    : allOptions;

  if (variant === "menu") {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className={`rounded p-1 transition hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${value ? "text-accent" : "text-muted-foreground"}`}
            aria-label={`${providerName} authentication options, ${triggerSelectionLabel}`}
            title={`${providerName} authentication`}
            disabled={disabled}
          >
            <SubscriptionProviderIcon provider={provider} className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" className="w-52 max-w-[calc(100vw-2rem)]">
          <DropdownMenuLabel>Session options</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuSub>
            <DropdownMenuSubTrigger
              disabled={disabled}
              aria-label={`${providerName} authentication`}
            >
              <SubscriptionProviderIcon provider={provider} className="size-3.5" />
              authentication
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              collisionPadding={8}
              className="w-36 max-w-[calc(100vw-2rem)] sm:w-72"
            >
              <DropdownMenuRadioGroup value={selected} onValueChange={handleChange}>
                {options.map((option) => (
                  <DropdownMenuRadioItem
                    key={option.value}
                    value={option.value}
                    disabled={disabled || option.disabled}
                    title={option.title}
                  >
                    <span className="truncate">{option.label}</span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {onlyApiKeyNote && (
                <p className="px-2 py-1.5 text-xs text-muted-foreground">{onlyApiKeyNote}</p>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="flex items-center gap-1.5">
        <SubscriptionProviderIcon provider={provider} className="size-4" />
        authentication
      </Label>
      <Select value={selected} onValueChange={handleChange} disabled={disabled}>
        <SelectTrigger id={id} aria-label={`${providerName} authentication`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem
              key={option.value}
              value={option.value}
              disabled={option.disabled}
              title={option.title}
            >
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p className="text-xs text-muted-foreground">
        {helpText ??
          (accountsSelectable
            ? `Provider-account mode overrides this provider's ${credential} for the session.`
            : `${getHarnessLabel(harness!)} runs ${providerName} on its ${credential}; connected accounts need ${needsLabel || "another harness"}.`)}
      </p>
    </div>
  );
}
