"use client";

import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import {
  apiKeyFieldsSchema,
  DEFAULT_KEY_VALUE_LIST_MAX_ENTRIES,
  formatSecretFingerprint,
  type ApiKeyFieldStatus,
  type CredentialField,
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PlusIcon } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

const CUSTOM_OPTION = "__custom__";
const UNSET_OPTION = "__unset__";

type KeyValueRow = { id: number; key: string; value: string };
type FormState = {
  /** Text of secret, text and select fields (the custom value for a select in custom mode). */
  values: Record<string, string>;
  customSelect: Record<string, boolean>;
  rows: Record<string, KeyValueRow[]>;
};

/** The stored key being edited; null when adding a new one. */
type ApiKeyStatus = Pick<ModelProviderApiKeyStatus, "id" | "fields">;

export interface ProviderApiKeyDialogProps {
  provider: ModelProviderDefinition;
  /** The stored key to edit; its presence selects edit mode. */
  status: ApiKeyStatus | null;
  onClose: () => void;
  onSaved: () => void;
}

function storedField(status: ApiKeyStatus | null, name: string): ApiKeyFieldStatus | undefined {
  return status?.fields[name];
}

/** An optional non-secret field with a stored value; emptying it sends "" so the server clears it. */
function hadStoredValue(status: ApiKeyStatus | null, field: CredentialField): boolean {
  if (!field.optional) return false;
  const stored = storedField(status, field.name);
  if (stored?.kind !== "value") return false;
  return typeof stored.value === "string"
    ? stored.value !== ""
    : Object.keys(stored.value).length > 0;
}

let nextRowId = 0;
function toRows(entries: Record<string, string>): KeyValueRow[] {
  return Object.entries(entries).map(([key, value]) => ({ id: nextRowId++, key, value }));
}

function initialState(fields: CredentialField[], status: ApiKeyStatus | null): FormState {
  const state: FormState = { values: {}, customSelect: {}, rows: {} };
  for (const field of fields) {
    const stored = storedField(status, field.name);
    const storedValue = stored?.kind === "value" ? stored.value : undefined;
    if (field.type === "keyValueList") {
      state.rows[field.name] =
        storedValue && typeof storedValue === "object" ? toRows(storedValue) : [];
    } else if (field.type === "select") {
      const value = typeof storedValue === "string" ? storedValue : (field.default ?? "");
      state.values[field.name] = value;
      state.customSelect[field.name] = value !== "" && !field.options.includes(value);
    } else if (field.type === "text") {
      state.values[field.name] = typeof storedValue === "string" ? storedValue : "";
    } else {
      state.values[field.name] = "";
    }
  }
  return state;
}

function secretPlaceholder(
  status: ApiKeyStatus | null,
  field: CredentialField
): string | undefined {
  const stored = storedField(status, field.name);
  if (stored?.kind !== "secret" || !stored.set) return undefined;
  const fingerprint = formatSecretFingerprint(stored);
  return fingerprint ? `Unchanged (${fingerprint})` : "Unchanged";
}

/**
 * Builds the request fields from the form. Blank fields are omitted (so a PATCH keeps the stored
 * value); a key/value list emptied in edit mode is sent as `{}` to clear it. Returns per-field
 * errors for rows the shared schema cannot see (a value without a key, duplicate keys).
 */
function buildFields(
  fields: CredentialField[],
  state: FormState,
  status: ApiKeyStatus | null
): { payload: ApiKeyFields; errors: Record<string, string> } {
  const payload: ApiKeyFields = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    if (field.type === "keyValueList") {
      const entries: Record<string, string> = {};
      for (const row of state.rows[field.name] ?? []) {
        const key = row.key.trim();
        if (!key && !row.value) continue;
        if (!key) {
          errors[field.name] = "Every entry needs a key.";
        } else if (Object.hasOwn(entries, key)) {
          errors[field.name] = `Duplicate key: ${key}`;
        } else {
          entries[key] = row.value;
        }
      }
      if (Object.keys(entries).length > 0) payload[field.name] = entries;
      else if (hadStoredValue(status, field)) payload[field.name] = "";
      continue;
    }
    const raw = state.values[field.name] ?? "";
    const value = field.type === "secret" ? raw : raw.trim();
    if (value) payload[field.name] = value;
    else if (field.type !== "secret" && hadStoredValue(status, field)) payload[field.name] = "";
  }
  return { payload, errors };
}

function selectedOption(field: CredentialField & { type: "select" }, state: FormState): string {
  if (state.customSelect[field.name]) return CUSTOM_OPTION;
  return state.values[field.name] ?? "";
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
  const idPrefix = useId();
  const [state, setState] = useState(() => initialState(fields, status));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [verification, setVerification] = useState<
    { ok: true } | { ok: false; error: string } | null
  >(null);
  const [busy, setBusy] = useState<"save" | "verify" | null>(null);
  const busyRef = useRef(false);
  /** Bumped on every edit so a verification response for earlier values is discarded. */
  const formRevisionRef = useRef(0);

  function patch(update: (draft: FormState) => FormState) {
    formRevisionRef.current += 1;
    setState(update);
    setVerification(null);
  }

  function setValue(name: string, value: string) {
    patch((current) => ({ ...current, values: { ...current.values, [name]: value } }));
  }

  function setRows(name: string, update: (rows: KeyValueRow[]) => KeyValueRow[]) {
    patch((current) => ({
      ...current,
      rows: { ...current.rows, [name]: update(current.rows[name] ?? []) },
    }));
  }

  /** Validates the form; returns the fields to send, or null after showing the errors. */
  function validate(): ApiKeyFields | null {
    const { payload, errors } = buildFields(fields, state, status);
    const result = apiKeyFieldsSchema(provider, editing ? "merge" : "replace").safeParse(payload);
    let general: string | null = null;
    if (!result.success) {
      for (const issue of result.error.issues) {
        const name = typeof issue.path[0] === "string" ? issue.path[0] : null;
        const message =
          issue.code === "invalid_type" && issue.input === undefined
            ? "This field is required."
            : issue.message;
        if (name && fields.some((field) => field.name === name)) errors[name] ??= message;
        else general ??= message;
      }
    }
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
      toast.success(`${provider.displayName} API key ${editing ? "updated" : "connected"}`);
      onSaved();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "Request failed");
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  function renderField(field: CredentialField) {
    // Inputs lock while saving; they stay editable during verification (revision-checked).
    const saving = busy === "save";
    const id = `${idPrefix}-${field.name}`;
    const helpId = field.help ? `${id}-help` : undefined;
    const error = fieldErrors[field.name];
    const errorId = error ? `${id}-error` : undefined;
    const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;
    const label = field.optional ? `${field.label} (optional)` : field.label;
    const common = { "aria-describedby": describedBy, "aria-invalid": error ? true : undefined };
    // A stored secret may stay blank when editing; the group role of a key/value list takes no required state.
    const required =
      !field.optional &&
      field.type !== "keyValueList" &&
      !(editing && field.type === "secret" && secretPlaceholder(status, field) !== undefined);
    const fieldProps = {
      ...common,
      "aria-required": required ? true : undefined,
      disabled: saving,
    };

    let control: React.ReactNode;
    if (field.type === "secret") {
      const placeholder = secretPlaceholder(status, field);
      control = field.multiline ? (
        <Textarea
          id={id}
          {...fieldProps}
          autoComplete="off"
          spellCheck={false}
          rows={6}
          className="font-mono text-xs"
          placeholder={placeholder}
          value={state.values[field.name] ?? ""}
          onChange={(event) => setValue(field.name, event.target.value)}
        />
      ) : (
        <Input
          id={id}
          {...fieldProps}
          type="password"
          autoComplete="off"
          placeholder={placeholder}
          value={state.values[field.name] ?? ""}
          onChange={(event) => setValue(field.name, event.target.value)}
        />
      );
    } else if (field.type === "text") {
      control = (
        <Input
          id={id}
          {...fieldProps}
          autoComplete="off"
          placeholder={field.placeholder}
          value={state.values[field.name] ?? ""}
          onChange={(event) => setValue(field.name, event.target.value)}
        />
      );
    } else if (field.type === "select") {
      const custom = state.customSelect[field.name];
      control = (
        <div className="space-y-2">
          <Select
            disabled={saving}
            value={selectedOption(field, state) || UNSET_OPTION}
            onValueChange={(choice) => {
              const custom = choice === CUSTOM_OPTION;
              patch((current) => ({
                ...current,
                customSelect: { ...current.customSelect, [field.name]: custom },
                values: {
                  ...current.values,
                  [field.name]: custom || choice === UNSET_OPTION ? "" : choice,
                },
              }));
            }}
          >
            <SelectTrigger id={id} {...fieldProps}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {!field.default && (
                <SelectItem value={UNSET_OPTION}>
                  {field.optional ? "Not set" : "Select…"}
                </SelectItem>
              )}
              {field.options.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
              {field.allowCustom && <SelectItem value={CUSTOM_OPTION}>Custom…</SelectItem>}
            </SelectContent>
          </Select>
          {custom && (
            <Input
              aria-label={`${field.label} (custom value)`}
              disabled={saving}
              autoComplete="off"
              value={state.values[field.name] ?? ""}
              onChange={(event) => setValue(field.name, event.target.value)}
            />
          )}
        </div>
      );
    } else {
      const rows = state.rows[field.name] ?? [];
      const maxEntries = field.maxEntries ?? DEFAULT_KEY_VALUE_LIST_MAX_ENTRIES;
      control = (
        <div className="space-y-2" role="group" aria-labelledby={`${id}-label`} {...common}>
          {rows.map((row, index) => (
            <div key={row.id} className="flex items-center gap-2">
              <Input
                aria-label={`${field.label} key ${index + 1}`}
                disabled={saving}
                autoComplete="off"
                value={row.key}
                onChange={(event) =>
                  setRows(field.name, (list) =>
                    list.map((item) =>
                      item.id === row.id ? { ...item, key: event.target.value } : item
                    )
                  )
                }
              />
              <Input
                aria-label={`${field.label} value ${index + 1}`}
                disabled={saving}
                autoComplete="off"
                value={row.value}
                onChange={(event) =>
                  setRows(field.name, (list) =>
                    list.map((item) =>
                      item.id === row.id ? { ...item, value: event.target.value } : item
                    )
                  )
                }
              />
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-label={`Remove ${field.label} entry ${index + 1}`}
                disabled={saving}
                onClick={() => setRows(field.name, (list) => list.filter((i) => i.id !== row.id))}
              >
                Remove
              </Button>
            </div>
          ))}
          <Button
            type="button"
            size="xs"
            variant="subtle"
            disabled={saving || rows.length >= maxEntries}
            onClick={() =>
              setRows(field.name, (list) => [...list, { id: nextRowId++, key: "", value: "" }])
            }
          >
            <PlusIcon className="size-3.5" />
            Add {field.label.toLowerCase()} entry
          </Button>
        </div>
      );
    }

    return (
      <div key={field.name} className="space-y-1.5">
        {field.type === "keyValueList" ? (
          <span id={`${id}-label`} className="text-sm font-medium text-foreground">
            {label}
          </span>
        ) : (
          <Label htmlFor={id}>{label}</Label>
        )}
        {control}
        {field.help && (
          <p id={helpId} className="text-xs text-muted-foreground">
            {field.help}
          </p>
        )}
        {error && (
          <p id={errorId} role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <Dialog open onOpenChange={(open) => !open && busy === null && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto">
        <DialogTitle>
          {editing ? "Edit" : "Connect"} {provider.displayName} API key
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
          {fields.map(renderField)}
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
