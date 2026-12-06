"use client";

import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  apiKeyCredentialName,
  apiKeyFieldsSchema,
  type ModelProviderApiKeyStatus,
  type ModelProviderDefinition,
} from "@open-inspect/shared/model-providers";
import {
  addProviderApiKey,
  updateProviderApiKey,
  verifyProviderApiKey,
  type ApiKeyFields,
} from "@/hooks/use-model-providers";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ErrorBanner } from "@/components/ui/error-banner";
import {
  buildCredentialPayload,
  collectSchemaIssues,
  CredentialFieldInput,
  initialCredentialFormState,
  type CredentialFormState,
} from "@/components/settings/credential-fields";

/** The stored key being edited; null when adding a new one. */
type ApiKeyStatus = Pick<ModelProviderApiKeyStatus, "id" | "fields">;

export interface ProviderApiKeyDialogProps {
  provider: ModelProviderDefinition;
  /** The stored key to edit; its presence selects edit mode. */
  status: ApiKeyStatus | null;
  onClose: () => void;
  onSaved: () => void;
}

/**
 * Connect or edit an API-key connection. Fields are rendered from the provider catalog, so a new
 * provider with several fields needs only a catalog entry. Validation is the shared zod schema.
 */
export function ProviderApiKeyDialog({
  provider,
  status,
  onClose,
  onSaved,
}: ProviderApiKeyDialogProps) {
  const fields = provider.apiKey?.fields ?? [];
  const editing = status !== null;
  const credential = apiKeyCredentialName(provider.id);
  const idPrefix = useId();
  const [state, setState] = useState(() =>
    initialCredentialFormState(fields, status?.fields ?? null)
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [verification, setVerification] = useState<
    { ok: true } | { ok: false; error: string } | null
  >(null);
  const [busy, setBusy] = useState<"save" | "verify" | null>(null);
  const busyRef = useRef(false);
  /** Bumped on every edit so a verification response for earlier values is discarded. */
  const formRevisionRef = useRef(0);

  function patch(update: (draft: CredentialFormState) => CredentialFormState) {
    formRevisionRef.current += 1;
    setState(update);
    setVerification(null);
  }

  /** Validates the form; returns the fields to send, or null after showing the errors. */
  function validate(): ApiKeyFields | null {
    const { payload, errors } = buildCredentialPayload(fields, state, status?.fields ?? null);
    const result = apiKeyFieldsSchema(provider, editing ? "merge" : "replace").safeParse(payload);
    const general = result.success
      ? null
      : collectSchemaIssues(result.error.issues, fields, errors);
    setFieldErrors(errors);
    setFormError(general);
    return Object.keys(errors).length === 0 && general === null && result.success ? payload : null;
  }

  async function run(action: "save" | "verify") {
    if (busyRef.current) return;
    setVerification(null);
    const payload = validate();
    if (!payload) return;
    busyRef.current = true;
    setBusy(action);
    const revision = formRevisionRef.current;
    try {
      if (action === "verify") {
        const result = await verifyProviderApiKey(provider.id, {
          keyId: status?.id,
          fields: payload,
        });
        if (revision === formRevisionRef.current) setVerification(result);
        return;
      }
      await (status
        ? updateProviderApiKey(provider.id, status.id, payload)
        : addProviderApiKey(provider.id, payload));
      toast.success(`${provider.displayName} ${credential} ${editing ? "updated" : "connected"}`);
      onSaved();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "Request failed");
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && busy === null && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>
          {editing ? "Edit" : "Connect"} {provider.displayName} {credential}
        </DialogTitle>
        <DialogDescription>
          {editing
            ? "Leave a secret blank to keep its stored value."
            : "Secret values are encrypted and never shown again."}
        </DialogDescription>
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void run("save");
          }}
        >
          {fields.map((field) => (
            <CredentialFieldInput
              key={field.name}
              field={field}
              idPrefix={idPrefix}
              state={state}
              onChange={patch}
              error={fieldErrors[field.name]}
              disabled={busy === "save"}
              stored={status?.fields ?? null}
            />
          ))}
          {formError && <ErrorBanner role="alert">{formError}</ErrorBanner>}
          {verification && (
            <p
              role="status"
              className={`text-sm ${verification.ok ? "text-success" : "text-destructive"}`}
            >
              {verification.ok ? "Verified: the provider accepted these credentials." : null}
              {verification.ok ? null : `Verification failed: ${verification.error}`}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="subtle" disabled={busy !== null} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy !== null}
              onClick={() => void run("verify")}
            >
              {busy === "verify" ? "Verifying…" : "Verify"}
            </Button>
            <Button type="submit" disabled={busy !== null}>
              {busy === "save" ? "Saving…" : editing ? "Save changes" : "Connect"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
