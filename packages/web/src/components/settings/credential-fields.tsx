"use client";

import type { ReactNode } from "react";
import {
  DEFAULT_KEY_VALUE_LIST_MAX_ENTRIES,
  formatSecretFingerprint,
  type ApiKeyFieldStatus,
  type CredentialField,
} from "@open-inspect/shared/model-providers";
import type { ApiKeyFields } from "@/hooks/use-model-providers";
import { Button } from "@/components/ui/button";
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

/**
 * The catalog-driven credential field form shared by the API-key dialog and the keyless
 * (configure) dialog: state, payload building and one field renderer.
 */

const CUSTOM_OPTION = "__custom__";
const UNSET_OPTION = "__unset__";

export type KeyValueRow = { id: number; key: string; value: string };
export type CredentialFormState = {
  /** Text of secret, text and select fields (the custom value for a select in custom mode). */
  values: Record<string, string>;
  customSelect: Record<string, boolean>;
  rows: Record<string, KeyValueRow[]>;
};

/** What is stored for each field; null when adding. */
export type StoredFields = Record<string, ApiKeyFieldStatus> | null;

function storedField(stored: StoredFields, name: string): ApiKeyFieldStatus | undefined {
  return stored?.[name];
}

/** An optional non-secret field with a stored value; emptying it sends "" so the server clears it. */
function hadStoredValue(stored: StoredFields, field: CredentialField): boolean {
  if (!field.optional) return false;
  const value = storedField(stored, field.name);
  if (value?.kind !== "value") return false;
  return typeof value.value === "string" ? value.value !== "" : Object.keys(value.value).length > 0;
}

let nextRowId = 0;
export function newRowId(): number {
  return nextRowId++;
}
function toRows(entries: Record<string, string>): KeyValueRow[] {
  return Object.entries(entries).map(([key, value]) => ({ id: nextRowId++, key, value }));
}

export function initialCredentialFormState(
  fields: CredentialField[],
  stored: StoredFields
): CredentialFormState {
  const state: CredentialFormState = { values: {}, customSelect: {}, rows: {} };
  for (const field of fields) {
    const current = storedField(stored, field.name);
    const storedValue = current?.kind === "value" ? current.value : undefined;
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

export function secretPlaceholder(
  stored: StoredFields,
  field: CredentialField
): string | undefined {
  const current = storedField(stored, field.name);
  if (current?.kind !== "secret" || !current.set) return undefined;
  const fingerprint = formatSecretFingerprint(current);
  return fingerprint ? `Unchanged (${fingerprint})` : "Unchanged";
}

/**
 * Builds the request fields from the form. Blank fields are omitted (so a PATCH keeps the stored
 * value); a key/value list emptied in edit mode is sent as `{}` to clear it. Returns per-field
 * errors for rows the shared schema cannot see (a value without a key, duplicate keys).
 */
export function buildCredentialPayload(
  fields: CredentialField[],
  state: CredentialFormState,
  stored: StoredFields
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
      else if (hadStoredValue(stored, field)) payload[field.name] = "";
      continue;
    }
    const raw = state.values[field.name] ?? "";
    const value = field.type === "secret" ? raw : raw.trim();
    if (value) payload[field.name] = value;
    else if (field.type !== "secret" && hadStoredValue(stored, field)) payload[field.name] = "";
  }
  return { payload, errors };
}

/** Maps shared-schema issues onto the form's fields; the rest become one general message. */
export function collectSchemaIssues(
  issues: readonly { path: PropertyKey[]; code: string; message: string; input?: unknown }[],
  fields: CredentialField[],
  errors: Record<string, string>
): string | null {
  let general: string | null = null;
  for (const issue of issues) {
    const name = typeof issue.path[0] === "string" ? issue.path[0] : null;
    const message =
      issue.code === "invalid_type" && issue.input === undefined
        ? "This field is required."
        : issue.message;
    if (name && fields.some((field) => field.name === name)) errors[name] ??= message;
    else general ??= message;
  }
  return general;
}

function selectedOption(
  field: CredentialField & { type: "select" },
  state: CredentialFormState
): string {
  if (state.customSelect[field.name]) return CUSTOM_OPTION;
  return state.values[field.name] ?? "";
}

export interface CredentialFieldProps {
  field: CredentialField;
  idPrefix: string;
  state: CredentialFormState;
  /** Applies an edit to the form state. */
  onChange: (update: (draft: CredentialFormState) => CredentialFormState) => void;
  error?: string;
  /** Inputs lock while saving. */
  disabled: boolean;
  /** Stored values of the connection being edited; null when adding. */
  stored: StoredFields;
  /** Extra help rendered under the control. */
  extraHelp?: ReactNode;
}

/** One catalog field: secret (single or multi line), text, select (optionally custom), key/value list. */
export function CredentialFieldInput({
  field,
  idPrefix,
  state,
  onChange,
  error,
  disabled,
  stored,
  extraHelp,
}: CredentialFieldProps) {
  const editing = stored !== null;
  const id = `${idPrefix}-${field.name}`;
  const helpId = field.help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;
  const label = field.optional ? `${field.label} (optional)` : field.label;
  const common = { "aria-describedby": describedBy, "aria-invalid": error ? true : undefined };
  // A stored secret may stay blank when editing; the group role of a key/value list takes no required state.
  const required =
    !field.optional &&
    field.type !== "keyValueList" &&
    !(editing && field.type === "secret" && secretPlaceholder(stored, field) !== undefined);
  const fieldProps = {
    ...common,
    "aria-required": required ? true : undefined,
    disabled,
  };

  function setValue(value: string) {
    onChange((current) => ({ ...current, values: { ...current.values, [field.name]: value } }));
  }

  function setRows(update: (rows: KeyValueRow[]) => KeyValueRow[]) {
    onChange((current) => ({
      ...current,
      rows: { ...current.rows, [field.name]: update(current.rows[field.name] ?? []) },
    }));
  }

  let control: ReactNode;
  if (field.type === "secret") {
    const placeholder = secretPlaceholder(stored, field);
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
        onChange={(event) => setValue(event.target.value)}
      />
    ) : (
      <Input
        id={id}
        {...fieldProps}
        type="password"
        autoComplete="off"
        placeholder={placeholder}
        value={state.values[field.name] ?? ""}
        onChange={(event) => setValue(event.target.value)}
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
        onChange={(event) => setValue(event.target.value)}
      />
    );
  } else if (field.type === "select") {
    const custom = state.customSelect[field.name];
    control = (
      <div className="space-y-2">
        <Select
          disabled={disabled}
          value={selectedOption(field, state) || UNSET_OPTION}
          onValueChange={(choice) => {
            const isCustom = choice === CUSTOM_OPTION;
            onChange((current) => ({
              ...current,
              customSelect: { ...current.customSelect, [field.name]: isCustom },
              values: {
                ...current.values,
                [field.name]: isCustom || choice === UNSET_OPTION ? "" : choice,
              },
            }));
          }}
        >
          <SelectTrigger id={id} {...fieldProps}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {!field.default && (
              <SelectItem value={UNSET_OPTION}>{field.optional ? "Not set" : "Select…"}</SelectItem>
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
            disabled={disabled}
            autoComplete="off"
            value={state.values[field.name] ?? ""}
            onChange={(event) => setValue(event.target.value)}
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
              disabled={disabled}
              autoComplete="off"
              value={row.key}
              onChange={(event) =>
                setRows((list) =>
                  list.map((item) =>
                    item.id === row.id ? { ...item, key: event.target.value } : item
                  )
                )
              }
            />
            <Input
              aria-label={`${field.label} value ${index + 1}`}
              disabled={disabled}
              autoComplete="off"
              value={row.value}
              onChange={(event) =>
                setRows((list) =>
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
              disabled={disabled}
              onClick={() => setRows((list) => list.filter((i) => i.id !== row.id))}
            >
              Remove
            </Button>
          </div>
        ))}
        <Button
          type="button"
          size="xs"
          variant="subtle"
          disabled={disabled || rows.length >= maxEntries}
          onClick={() => setRows((list) => [...list, { id: nextRowId++, key: "", value: "" }])}
        >
          <PlusIcon className="size-3.5" />
          Add {field.label.toLowerCase()} entry
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-1.5">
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
      {extraHelp}
      {error && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
