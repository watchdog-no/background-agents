"use client";

import { useState } from "react";
import {
  getModelProvider,
  MODEL_PROVIDERS,
  type CredentialField,
  type LegacyOAuthMigrationOutcome,
  type MigrationReport,
  type MigrationScopeRef,
  type MigrationSkipReason,
  type ModelProviderId,
} from "@open-inspect/shared/model-providers";
import { ConfirmationDialog } from "@/components/confirmation-dialog";
import { SettingsCardSection } from "@/components/settings/settings-card-section";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { migrateProviderSecrets } from "@/hooks/use-model-providers";

/** Env var names that provider API keys were once read from, taken from the provider catalog. */
const PROVIDER_ENV_VARS = [
  ...new Set(
    MODEL_PROVIDERS.flatMap((provider) =>
      "apiKey" in provider
        ? (provider.apiKey.fields as readonly CredentialField[]).flatMap((field) =>
            field.envVar ? [field.envVar] : []
          )
        : []
    )
  ),
];

const SKIP_REASONS: Record<MigrationSkipReason, string> = {
  already_configured: "already has an API key",
  incomplete: "missing required fields",
  write_failed: "could not be saved",
  decrypt_failed: "could not be decrypted",
  invalid: "has invalid values",
};

/** Global legacy OAuth secrets (OPENAI_OAUTH_*, XAI_OAUTH_*) that become subscription accounts. */
const LEGACY_OAUTH_KEY_PATTERN = /^(OPENAI|XAI)_OAUTH_/;

/** What happened to a provider's global legacy OAuth secrets; dry runs say what would happen. */
function subscriptionOutcomeLabel(outcome: LegacyOAuthMigrationOutcome, dryRun: boolean): string {
  switch (outcome) {
    case "migrated":
      return dryRun
        ? "would be connected as a subscription account, then its secrets deleted"
        : "connected as a subscription account; its secrets were deleted";
    case "already_connected":
      return "already has a subscription account; secrets left in place";
    case "incomplete":
      return "missing the refresh token or account ID; secrets left in place";
    case "decrypt_failed":
      return "could not be decrypted; secrets left in place";
    case "connect_failed":
      return "the refresh token was refused; secrets kept. Connect the account under Model Providers";
  }
}

function providerName(id: ModelProviderId): string {
  return getModelProvider(id)?.displayName ?? id;
}

function scopeLabel(scope: MigrationScopeRef): string {
  switch (scope.kind) {
    case "global":
      return "global";
    case "team":
      return `team ${scope.id}`;
    case "repo":
      return `repository ${scope.id}`;
    case "environment":
      return `environment ${scope.id}`;
  }
}

function isEmpty(report: MigrationReport): boolean {
  return (
    report.migrated.length === 0 &&
    report.skipped.length === 0 &&
    report.conflicts.length === 0 &&
    report.deleted.length === 0 &&
    report.leftovers.length === 0 &&
    (report.subscriptions ?? []).length === 0
  );
}

function ReportList({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <h4 className="text-sm font-medium text-foreground">{title}</h4>
      <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">{children}</ul>
    </div>
  );
}

function MigrationReportView({ report }: { report: MigrationReport }) {
  const { dryRun } = report;
  return (
    <div className="mt-4 space-y-4 border-t border-border-muted pt-4" aria-label="Migration report">
      <p className="text-sm font-medium text-foreground">
        {dryRun ? "Preview: nothing was changed." : "Migration complete."}
      </p>
      {isEmpty(report) ? (
        <p className="text-sm text-muted-foreground">Nothing to migrate.</p>
      ) : (
        <>
          {report.migrated.length > 0 && (
            <ReportList title={dryRun ? "Would migrate" : "Migrated"}>
              {report.migrated.map(({ provider, sources }) => (
                <li key={provider}>
                  {providerName(provider)}:{" "}
                  {sources.map((s) => `${s.envVar} from ${scopeLabel(s.scope)}`).join(", ")}
                </li>
              ))}
            </ReportList>
          )}
          {report.subscriptions && report.subscriptions.length > 0 && (
            <ReportList title="Subscription accounts from legacy OAuth secrets">
              {report.subscriptions.map(({ provider, outcome }) => (
                <li key={provider}>
                  {providerName(provider)}: {subscriptionOutcomeLabel(outcome, dryRun)}
                </li>
              ))}
            </ReportList>
          )}
          {report.skipped.length > 0 && (
            <ReportList title="Skipped">
              {report.skipped.map(({ provider, reason }) => (
                <li key={`${provider}:${reason}`}>
                  {providerName(provider)}: {SKIP_REASONS[reason]}
                </li>
              ))}
            </ReportList>
          )}
          {report.conflicts.length > 0 && (
            <ReportList title="Conflicts (kept, resolve manually)">
              {report.conflicts.map(({ provider, envVar, scopes }) => (
                <li key={`${provider}:${envVar}`}>
                  {providerName(provider)}: {envVar} has different values in{" "}
                  {scopes.map(scopeLabel).join(", ")}
                </li>
              ))}
            </ReportList>
          )}
          {report.deleted.length > 0 && (
            <ReportList title={dryRun ? "Would delete" : "Deleted"}>
              {report.deleted.map(({ scope, key }) => (
                <li key={`${scopeLabel(scope)}:${key}`}>
                  {key} ({scopeLabel(scope)})
                </li>
              ))}
            </ReportList>
          )}
          {report.leftovers.length > 0 && (
            <ReportList title="Left in place">
              {report.leftovers.map(({ scope, key }) => (
                <li key={`${scopeLabel(scope)}:${key}`}>
                  {key} ({scopeLabel(scope)}):{" "}
                  {LEGACY_OAUTH_KEY_PATTERN.test(key)
                    ? "not migrated, it may belong to a different account. Review it, and connect that account under Model Providers if needed"
                    : "kept, ignored at runtime"}
                </li>
              ))}
            </ReportList>
          )}
        </>
      )}
    </div>
  );
}

export function MigrationsSettings() {
  const [pending, setPending] = useState<"preview" | "run" | null>(null);
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function execute(dryRun: boolean) {
    setPending(dryRun ? "preview" : "run");
    setError(null);
    try {
      setReport(await migrateProviderSecrets({ dryRun }));
    } catch (caught) {
      setReport(null);
      setError(caught instanceof Error ? caught.message : "Migration failed");
    } finally {
      setPending(null);
    }
  }

  const busy = pending !== null;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">Migrations</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Run one-time data migrations after upgrading. Each one is safe to run more than once.
        </p>
      </div>

      <SettingsCardSection
        title="Provider API keys from secrets"
        description={`Provider API keys saved as global, team, repository, or environment secrets (${PROVIDER_ENV_VARS.join(", ")}) are no longer used by sessions. This copies them into Model Providers and deletes the migrated secrets. Global values win; conflicting scoped values are reported and kept. Global legacy OpenAI and xAI OAuth secrets (OPENAI_OAUTH_*, XAI_OAUTH_*) become subscription accounts; sessions no longer read them, and repository or environment scoped ones are ignored. Google Vertex billing labels (GOOGLE_VERTEX_LABELS_JSON) are never migrated; enter them under Settings > Model Providers.`}
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="subtle" disabled={busy} onClick={() => void execute(true)}>
            {pending === "preview" ? "Previewing..." : "Preview"}
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setConfirmOpen(true)}>
            {pending === "run" ? "Migrating..." : "Run migration"}
          </Button>
        </div>
        {error && (
          <ErrorBanner role="alert" className="mt-4">
            {error}
          </ErrorBanner>
        )}
        {report && <MigrationReportView report={report} />}
      </SettingsCardSection>

      <ConfirmationDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Run migration?"
        description="This copies provider API keys from secrets into Model Providers, connects global legacy OpenAI and xAI OAuth secrets as subscription accounts, and permanently deletes the migrated secrets. Use Preview first to see what will change."
        actionLabel="Run migration"
        onConfirm={() => void execute(false)}
      />
    </div>
  );
}
