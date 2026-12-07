"use client";

import { useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  credentialFieldsSchema,
  type ApiKeyFieldStatus,
} from "@open-inspect/shared/model-providers";
import {
  keylessSubscriptionFields,
  type ModelProviderAccount,
  type SubscriptionProviderId,
} from "@open-inspect/shared/types/provider-accounts";
import { accountSavedMessage, keylessAccountName } from "@/lib/credential-copy";
import { connectProviderAccount, reconnectProviderAccount } from "@/hooks/use-provider-accounts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ErrorBanner } from "@/components/ui/error-banner";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  buildCredentialPayload,
  collectSchemaIssues,
  CredentialFieldInput,
  initialCredentialFormState,
  type CredentialFormState,
} from "@/components/settings/credential-fields";

/** The subscription providers configured with fields alone, with no OAuth step. */
export type KeylessSubscriptionProviderId = Extract<
  SubscriptionProviderId,
  "google-vertex" | "amazon-bedrock"
>;

export interface ProviderConfigureDialogProps {
  provider: KeylessSubscriptionProviderId;
  /** The keyless account to edit; null connects a new one. */
  account: ModelProviderAccount | null;
  onClose: () => void;
  onSaved: (result: { operation: "create" | "reconnect" }) => void;
}

/** Stored config as field statuses, so the shared renderer can prefill an edit. */
function storedFromConfig(account: ModelProviderAccount | null) {
  if (!account) return null;
  const stored: Record<string, ApiKeyFieldStatus> = {};
  for (const [name, value] of Object.entries(account.config ?? {})) {
    stored[name] = { kind: "value", value };
  }
  return stored;
}

/**
 * Connect or edit a keyless account: the provider's non-secret fields, saved directly. The
 * credentials themselves come from the sandbox environment, so there is no secret field and no
 * OAuth step.
 */
export function ProviderConfigureDialog({
  provider,
  account,
  onClose,
  onSaved,
}: ProviderConfigureDialogProps) {
  const fields = useMemo(() => keylessSubscriptionFields(provider), [provider]);
  const stored = useMemo(() => storedFromConfig(account), [account]);
  const editing = account !== null;
  // Saving an edit reconnects the account, which makes a disabled one active again.
  const enables = account?.status === "disabled";
  const accountName = keylessAccountName(provider);
  const idPrefix = useId();
  // In edit mode with no config, disable the form
  const configMissing = editing && account && !account.config;
  const [state, setState] = useState<CredentialFormState>(() =>
    initialCredentialFormState(fields, stored)
  );
  const [displayName, setDisplayName] = useState(accountName);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busyRef = useRef(false);

  async function save() {
    if (busyRef.current) return;
    const { payload, errors } = buildCredentialPayload(fields, state, stored);
    const result = credentialFieldsSchema(fields, "replace").safeParse(payload);
    const general = result.success
      ? null
      : collectSchemaIssues(result.error.issues, fields, errors);
    const name = displayName.trim();
    setFieldErrors(errors);
    setFormError(general ?? (!editing && !name ? "Enter a name." : null));
    if (Object.keys(errors).length > 0 || general !== null || !result.success) return;
    if (!editing && !name) return;
    busyRef.current = true;
    setSaving(true);
    try {
      if (account) {
        await reconnectProviderAccount(account.id, { provider, fields: payload });
      } else {
        await connectProviderAccount({ provider, displayName: name, fields: payload });
      }
      toast.success(accountSavedMessage(provider, account ? "reconnect" : "create"));
      onSaved({ operation: account ? "reconnect" : "create" });
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "Request failed");
    } finally {
      busyRef.current = false;
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>
          {editing ? (enables ? "Edit and enable" : "Edit") : "Connect"} {accountName}
        </DialogTitle>
        <DialogDescription>Uses credentials provided by the environment.</DialogDescription>
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          {configMissing ? (
            <ErrorBanner role="alert">
              This connection&apos;s settings couldn&apos;t be loaded. Reload the page and try
              again.
            </ErrorBanner>
          ) : (
            <>
              {!editing && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-name`}>Name</Label>
                  <Input
                    id={`${idPrefix}-name`}
                    autoComplete="off"
                    maxLength={100}
                    disabled={saving}
                    value={displayName}
                    onChange={(event) => {
                      setDisplayName(event.target.value);
                      setFormError(null);
                    }}
                  />
                </div>
              )}
              {fields.map((field) => (
                <CredentialFieldInput
                  key={field.name}
                  field={field}
                  idPrefix={idPrefix}
                  state={state}
                  onChange={(update) => {
                    setState(update);
                    setFormError(null);
                    setFieldErrors((current) => {
                      if (!(field.name in current)) return current;
                      const { [field.name]: _cleared, ...rest } = current;
                      return rest;
                    });
                  }}
                  error={fieldErrors[field.name]}
                  disabled={saving}
                  stored={stored}
                />
              ))}
              {formError && <ErrorBanner role="alert">{formError}</ErrorBanner>}
            </>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="subtle" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving || configMissing}>
              {saving
                ? "Saving…"
                : editing
                  ? enables
                    ? "Save and enable"
                    : "Save changes"
                  : "Connect"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
