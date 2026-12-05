"use client";

import { useEffect, useState } from "react";
import useSWR, { mutate } from "swr";
import { toast } from "sonner";
import {
  encodeRepositoryPathSegments,
  parseRepositoryFullName,
} from "@open-inspect/shared/types/repositories";
import type { EnrichedRepository } from "@open-inspect/shared/types/repository-catalog";
import {
  DEFAULT_LINEAR_UNBOUND_CHANNELS,
  type IntegrationConfigurationStatus,
  type LinearBotGlobalSettings,
  type LinearBotSettings,
  type LinearGlobalConfig,
} from "@open-inspect/shared/types/integrations";
import {
  getValidModelOrDefault,
  isValidModel,
  type ModelCategory,
} from "@open-inspect/shared/models";
import {
  DEFAULT_HARNESS,
  checkHarnessCompatibility,
  getHarnessCapabilities,
  getHarnessLabel,
  getHarnessReasoningConfig,
  getValidHarnessOrDefault,
  isValidHarnessReasoningEffort,
  reconcileProviderSelectionsForHarness,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import type { ModelProviderSelections } from "@open-inspect/shared/types/provider-accounts";
import { useEnabledModels } from "@/hooks/use-enabled-models";
import {
  selectableModelOptionsForHarness,
  shouldClearModelForHarness,
} from "@/lib/session-harness";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { IntegrationSettingsSkeleton } from "./integration-settings-skeleton";
import { SettingsCardSection } from "../settings-card-section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ModelReasoningDefaultsFields } from "./model-reasoning-defaults-fields";
import { HarnessSelect } from "./harness-select";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { AddRepositoryOverride } from "../add-repository-override";
import { RepositoryScopeSelector } from "./repository-scope-selector";
import { UnconnectedModelSelectItem } from "./unconnected-model-select-item";
import { UNCONNECTED_DEFAULT_CONSEQUENCE } from "./model-reasoning-defaults-fields";
import {
  IntegrationProviderAuthFields,
  providerSelectionsForHarness,
  savedProviderSelections,
} from "./integration-provider-auth-fields";
import {
  ClassificationModelField,
  IntegrationNotConfiguredNotice,
  seedSavedSettings,
  settingsSaveValidationError,
} from "./classification-model-field";

const GLOBAL_SETTINGS_KEY = "/api/integration-settings/linear";
const REPO_SETTINGS_KEY = "/api/integration-settings/linear/repos";
const INHERIT_MODEL_VALUE = "__inherit__";

interface GlobalResponse {
  settings: LinearGlobalConfig | null;
  /** Classification status; absent from older control planes or when it cannot be read. */
  status?: IntegrationConfigurationStatus;
}

interface RepoSettingsEntry {
  repo: string;
  settings: LinearBotSettings;
}

interface RepoListResponse {
  repos: RepoSettingsEntry[];
}

interface ReposResponse {
  repos: EnrichedRepository[];
}

/**
 * Displays Linear integration settings with global and repository edits gated by their respective permissions.
 */
export function LinearIntegrationSettings() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canManageGlobal = hasPermission("integrations.manage");
  const canManageRepos = hasPermission("repositories.settings.manage");
  const { data: globalData, isLoading: globalLoading } =
    useSWR<GlobalResponse>(GLOBAL_SETTINGS_KEY);
  const { data: repoSettingsData, isLoading: repoSettingsLoading } =
    useSWR<RepoListResponse>(REPO_SETTINGS_KEY);
  const { data: reposData } = useSWR<ReposResponse>("/api/repos");
  // Pickers offer only enabled models from connected providers.
  const { enabledModelOptions, providerConnections, loading: modelsLoading } = useEnabledModels();

  if (globalLoading || repoSettingsLoading) {
    return <IntegrationSettingsSkeleton />;
  }

  const settings = globalData?.settings;
  const repoOverrides = repoSettingsData?.repos ?? [];
  const availableRepos = reposData?.repos ?? [];

  return (
    <div>
      <h2 className="text-lg font-semibold text-foreground mb-1">Linear Agent</h2>
      <p className="text-sm text-muted-foreground mb-6">
        Configure model defaults, repository scope, and runtime behavior for Linear-triggered
        sessions.
      </p>

      <IntegrationNotConfiguredNotice status={globalData?.status} />

      <SettingsCardSection
        title="Connection"
        description="Linear uses control-plane repository access."
      >
        {availableRepos.length > 0 ? (
          <p className="text-sm text-muted-foreground">
            Repository access is available. You can target all repos or limit the integration to a
            selected allowlist.
          </p>
        ) : (
          <p className="text-sm text-warning bg-warning-muted border border-warning/20 px-4 py-3 rounded-sm">
            No repositories are currently accessible from the control plane. Repository filtering is
            unavailable until repository access is configured.
          </p>
        )}
      </SettingsCardSection>

      <fieldset disabled={!canManageGlobal} className="min-w-0">
        <GlobalSettingsSection
          settings={settings}
          canManageGlobal={canManageGlobal}
          availableRepos={availableRepos}
          enabledModelOptions={enabledModelOptions}
          providerConnections={providerConnections}
          modelsLoading={modelsLoading}
        />
      </fieldset>

      <SettingsCardSection
        title="Repository Overrides"
        description="Override model selection and behavior for specific repositories. The unbound Linear teams policy is workspace-wide and cannot be overridden per repository."
      >
        <fieldset disabled={!canManageRepos} className="min-w-0">
          <RepoOverridesSection
            overrides={repoOverrides}
            availableRepos={availableRepos}
            enabledModelOptions={enabledModelOptions}
            providerConnections={providerConnections}
            inheritedHarness={getValidHarnessOrDefault(settings?.defaults?.harness)}
            inheritedModel={settings?.defaults?.model}
            inheritedReasoningEffort={settings?.defaults?.reasoningEffort}
          />
        </fieldset>
      </SettingsCardSection>
    </div>
  );
}

function GlobalSettingsSection({
  settings,
  canManageGlobal,
  availableRepos,
  enabledModelOptions,
  providerConnections,
  modelsLoading = false,
}: {
  settings: LinearGlobalConfig | null | undefined;
  canManageGlobal: boolean;
  availableRepos: EnrichedRepository[];
  /** Every enabled model; pickers filter them by harness and provider connection. */
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  modelsLoading?: boolean;
}) {
  const [harness, setHarness] = useState<HarnessId>(
    getValidHarnessOrDefault(settings?.defaults?.harness)
  );
  const [model, setModel] = useState(settings?.defaults?.model ?? "");
  const [effort, setEffort] = useState(settings?.defaults?.reasoningEffort ?? "");
  const [providerSelections, setProviderSelections] = useState<ModelProviderSelections>(
    settings?.defaults?.providerSelections ?? {}
  );
  const [enabledRepos, setEnabledRepos] = useState<string[]>(settings?.enabledRepos ?? []);
  const [repoScopeMode, setRepoScopeMode] = useState<"all" | "selected">(
    settings?.enabledRepos == null ? "all" : "selected"
  );
  const [allowUserPreferenceOverride, setAllowUserPreferenceOverride] = useState(
    settings?.defaults?.allowUserPreferenceOverride ?? true
  );
  const [allowLabelModelOverride, setAllowLabelModelOverride] = useState(
    settings?.defaults?.allowLabelModelOverride ?? true
  );
  const [emitToolProgressActivities, setEmitToolProgressActivities] = useState(
    settings?.defaults?.emitToolProgressActivities ?? true
  );
  const [issueSessionInstructions, setIssueSessionInstructions] = useState(
    settings?.defaults?.issueSessionInstructions ?? ""
  );
  const [unboundChannels, setUnboundChannels] = useState<"workspace" | "reject">(
    settings?.defaults?.unboundChannels ?? DEFAULT_LINEAR_UNBOUND_CHANNELS
  );
  const [classificationModel, setClassificationModel] = useState(
    settings?.defaults?.classificationModel ?? ""
  );
  const [classificationError, setClassificationError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [showResetDialog, setShowResetDialog] = useState(false);

  useEffect(() => {
    if (settings === undefined || dirty || saving) return;
    setClassificationModel(settings?.defaults?.classificationModel ?? "");
    setHarness(getValidHarnessOrDefault(settings?.defaults?.harness));
    setModel(settings?.defaults?.model ?? "");
    setEffort(settings?.defaults?.reasoningEffort ?? "");
    setProviderSelections(settings?.defaults?.providerSelections ?? {});
    setEnabledRepos(settings?.enabledRepos ?? []);
    setRepoScopeMode(settings?.enabledRepos == null ? "all" : "selected");
    setAllowUserPreferenceOverride(settings?.defaults?.allowUserPreferenceOverride ?? true);
    setAllowLabelModelOverride(settings?.defaults?.allowLabelModelOverride ?? true);
    setEmitToolProgressActivities(settings?.defaults?.emitToolProgressActivities ?? true);
    setIssueSessionInstructions(settings?.defaults?.issueSessionInstructions ?? "");
    setUnboundChannels(settings?.defaults?.unboundChannels ?? DEFAULT_LINEAR_UNBOUND_CHANNELS);
  }, [settings, dirty, saving]);

  const isConfigured = settings !== null && settings !== undefined;
  const harnessNeedsModel = getHarnessCapabilities(harness).modelFamilies !== "any";
  const invalidModelSelection =
    (harnessNeedsModel && !model) ||
    (model !== "" && (!isValidModel(model) || shouldClearModelForHarness(harness, model)));
  const resetNotice =
    "Reset all Linear settings to defaults? New sessions run on OpenCode, both label/user model overrides are enabled, and the default policy for unbound Linear teams is restored. The saved classification model is kept.";

  const handleReset = () => {
    setShowResetDialog(true);
  };

  const handleConfirmReset = async () => {
    if (!canManageGlobal || saving) return;
    setSaving(true);
    setError("");

    // Keep the saved classification model, as Slack's Reset does: write a blob with just it
    // (the API requires it on every PUT), or delete the row when none is saved.
    const savedClassificationModel = settings?.defaults?.classificationModel;
    const resetBody: LinearGlobalConfig | null = savedClassificationModel
      ? { defaults: { classificationModel: savedClassificationModel } }
      : null;

    try {
      const res = resetBody
        ? await browserApiFetch(GLOBAL_SETTINGS_KEY, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ settings: resetBody }),
          })
        : await browserApiFetch(GLOBAL_SETTINGS_KEY, { method: "DELETE" });

      if (res.ok) {
        mutate(GLOBAL_SETTINGS_KEY, seedSavedSettings<GlobalResponse>(resetBody));
        setHarness(DEFAULT_HARNESS);
        setModel("");
        setEffort("");
        setProviderSelections({});
        setEnabledRepos([]);
        setRepoScopeMode("all");
        setAllowUserPreferenceOverride(true);
        setAllowLabelModelOverride(true);
        setEmitToolProgressActivities(true);
        setIssueSessionInstructions("");
        setUnboundChannels(DEFAULT_LINEAR_UNBOUND_CHANNELS);
        setClassificationModel(savedClassificationModel ?? "");
        setClassificationError(null);
        setDirty(false);
        toast.success("Settings reset to defaults.");
      } else {
        const data = await res.json();
        setClassificationError(settingsSaveValidationError(data));
        toast.error(data.error || "Failed to reset settings");
      }
    } catch {
      toast.error("Failed to reset settings");
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!canManageGlobal || saving || !dirty || invalidModelSelection || !classificationModel) {
      return;
    }
    setSaving(true);
    setError("");
    setClassificationError(null);

    const defaults: LinearBotGlobalSettings = {
      classificationModel,
      allowUserPreferenceOverride,
      allowLabelModelOverride,
      emitToolProgressActivities,
      unboundChannels,
    };

    if (harness !== DEFAULT_HARNESS) defaults.harness = harness;
    if (model) defaults.model = model;
    if (effort) defaults.reasoningEffort = effort;
    const pins = savedProviderSelections(harness, providerSelections, classificationModel);
    if (pins) defaults.providerSelections = pins;
    if (issueSessionInstructions) defaults.issueSessionInstructions = issueSessionInstructions;

    const body: LinearGlobalConfig = { defaults };
    if (repoScopeMode === "selected") {
      body.enabledRepos = enabledRepos;
    }

    try {
      const res = await browserApiFetch(GLOBAL_SETTINGS_KEY, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ settings: body }),
      });

      if (res.ok) {
        mutate(GLOBAL_SETTINGS_KEY, seedSavedSettings<GlobalResponse>(body));
        toast.success("Settings saved.");
        setDirty(false);
      } else {
        const data = await res.json();
        setClassificationError(settingsSaveValidationError(data));
        toast.error(data.error || "Failed to save settings");
      }
    } catch {
      toast.error("Failed to save settings");
    } finally {
      setSaving(false);
    }
  };

  const toggleRepo = (fullName: string) => {
    const lower = fullName.toLowerCase();
    setEnabledRepos((prev) =>
      prev.includes(lower) ? prev.filter((r) => r !== lower) : [...prev, lower]
    );
    setDirty(true);
    setError("");
  };

  return (
    <SettingsCardSection
      title="Defaults & Scope"
      description="Global model, runtime behavior, and repository scope."
    >
      <fieldset disabled={saving} className="min-w-0">
        {error && <Message tone="error" text={error} />}

        <ClassificationModelField
          id="linear-classification-model"
          integrationName="Linear"
          purpose="which repository an issue belongs to"
          value={classificationModel}
          providerConnections={providerConnections}
          loading={modelsLoading}
          disabled={!canManageGlobal || saving}
          error={classificationError}
          onChange={(next) => {
            setClassificationModel(next);
            setClassificationError(null);
            setDirty(true);
            setError("");
          }}
        />

        <div className="mb-4">
          <label
            htmlFor="linear-unbound-channels"
            className="block text-sm font-medium text-foreground mb-2"
          >
            Unbound Linear teams
          </label>
          <p id="linear-unbound-channels-help" className="text-xs text-muted-foreground mb-2">
            Choose what happens when a request comes from a Linear team without a team binding.
            Manage bindings in a team&apos;s Channels tab. This policy applies workspace-wide.
          </p>
          <Select
            value={unboundChannels}
            disabled={!canManageGlobal || saving}
            onValueChange={(value) => {
              setUnboundChannels(value as "workspace" | "reject");
              setDirty(true);
              setError("");
            }}
          >
            <SelectTrigger
              id="linear-unbound-channels"
              aria-describedby="linear-unbound-channels-help"
              className="w-full sm:w-96"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="workspace">Create workspace-level sessions</SelectItem>
              <SelectItem value="reject">Reject requests until bound</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="mb-4">
          <label
            htmlFor="linear-harness"
            className="block text-sm font-medium text-foreground mb-2"
          >
            Agent harness
          </label>
          <p id="linear-harness-help" className="text-xs text-muted-foreground mb-2">
            Harness for new Linear sessions; running sessions keep theirs. Claude Agent runs
            Anthropic models only. Linear refuses to launch a session whose resolved model its
            harness cannot run, including model labels and user preferences. Claude Agent sessions
            use the default Claude account when it is the Default connection in Model Providers, and
            the Anthropic API key otherwise.
          </p>
          <HarnessSelect
            id="linear-harness"
            describedBy="linear-harness-help"
            className="w-full sm:w-96"
            value={harness}
            onChange={(nextHarness = DEFAULT_HARNESS) => {
              setHarness(nextHarness);
              setProviderSelections((current) =>
                reconcileProviderSelectionsForHarness(nextHarness, current)
              );
              if (shouldClearModelForHarness(nextHarness, model)) {
                setModel("");
                setEffort("");
              } else if (
                model &&
                effort &&
                !isValidHarnessReasoningEffort(nextHarness, model, effort)
              ) {
                setEffort("");
              }
              setClassificationError(null);
              setDirty(true);
              setError("");
            }}
          />
        </div>

        <ModelReasoningDefaultsFields
          model={model}
          harness={harness}
          reasoningEffort={effort}
          enabledModelOptions={enabledModelOptions}
          modelRequired={harnessNeedsModel}
          providerConnections={providerConnections}
          onChange={(nextModel, nextEffort) => {
            setModel(nextModel);
            setEffort(nextEffort);
            setClassificationError(null);
            setDirty(true);
            setError("");
          }}
        />
        {invalidModelSelection && (
          <p className="text-xs text-destructive mb-4">
            Choose a default model {getHarnessLabel(harness)} can run.
          </p>
        )}

        <div className="mb-4">
          <p className="block text-sm font-medium text-foreground mb-2">Authentication</p>
          <IntegrationProviderAuthFields
            harness={harness}
            value={providerSelections}
            classificationModel={classificationModel}
            disabled={!canManageGlobal || saving}
            description="How each provider authenticates Linear sessions. Default follows the provider's Default connection in Model Providers. A pin the session's harness cannot use, such as after a model label picks another harness, falls back to Default."
            onChange={(next) => {
              setProviderSelections(next);
              setClassificationError(null);
              setDirty(true);
              setError("");
            }}
          />
        </div>

        <div className="grid sm:grid-cols-2 gap-2 mb-4">
          <label className="flex items-center justify-between px-3 py-2 border border-border rounded-sm cursor-pointer hover:bg-muted/50 transition text-sm">
            <span>Allow user model preferences</span>
            <Checkbox
              checked={allowUserPreferenceOverride}
              onCheckedChange={(checked) => {
                setAllowUserPreferenceOverride(!!checked);
                setDirty(true);
                setError("");
              }}
            />
          </label>
          <label className="flex items-center justify-between px-3 py-2 border border-border rounded-sm cursor-pointer hover:bg-muted/50 transition text-sm">
            <span>Allow model labels (model:*)</span>
            <Checkbox
              checked={allowLabelModelOverride}
              onCheckedChange={(checked) => {
                setAllowLabelModelOverride(!!checked);
                setDirty(true);
                setError("");
              }}
            />
          </label>
        </div>

        <div className="mb-4">
          <label className="flex items-center justify-between px-3 py-2 border border-border rounded-sm cursor-pointer hover:bg-muted/50 transition text-sm">
            <span>Emit tool progress activities</span>
            <Checkbox
              checked={emitToolProgressActivities}
              onCheckedChange={(checked) => {
                setEmitToolProgressActivities(!!checked);
                setDirty(true);
                setError("");
              }}
            />
          </label>
        </div>

        <div className="mb-4">
          <label
            htmlFor="linear-issue-session-instructions"
            className="block text-sm font-medium text-foreground mb-1"
          >
            Issue Session Instructions
          </label>
          <p className="text-xs text-muted-foreground mb-2">
            Custom instructions appended to agent prompts for all Linear issue sessions. Use this to
            guide how the agent approaches issues (e.g., coding standards, preferred tools, MR
            conventions).
          </p>
          <Textarea
            id="linear-issue-session-instructions"
            value={issueSessionInstructions}
            onChange={(e) => {
              setIssueSessionInstructions(e.target.value);
              setDirty(true);
              setError("");
            }}
            rows={3}
            placeholder="e.g., Always run tests before pushing changes. Prefer minimal diffs."
            className="resize-y"
          />
        </div>

        <RepositoryScopeSelector
          name="linear-repo-scope"
          mode={repoScopeMode}
          onModeChange={(mode) => {
            setRepoScopeMode(mode);
            setDirty(true);
            setError("");
          }}
          availableRepos={availableRepos}
          enabledRepos={enabledRepos}
          onToggleRepo={toggleRepo}
          allRepositoriesDescription="Linear events can run against every accessible repository."
          selectedRepositoriesDescription="Linear events run only for repositories in the allowlist."
          emptySelectionWarning="No repositories selected. The Linear integration will ignore all issues."
        />

        <div className="flex items-center gap-2">
          <Button
            onClick={handleSave}
            disabled={saving || !dirty || invalidModelSelection || !classificationModel}
          >
            {saving ? "Saving..." : "Save"}
          </Button>

          {isConfigured && (
            <Button variant="destructive" onClick={handleReset} disabled={saving}>
              Reset to defaults
            </Button>
          )}
        </div>
      </fieldset>
      <AlertDialog open={showResetDialog} onOpenChange={setShowResetDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset to defaults</AlertDialogTitle>
            <AlertDialogDescription>{resetNotice}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmReset} disabled={!canManageGlobal || saving}>
              Reset
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCardSection>
  );
}

function RepoOverridesSection({
  overrides,
  availableRepos,
  enabledModelOptions,
  providerConnections,
  inheritedHarness,
  inheritedModel,
  inheritedReasoningEffort,
}: {
  overrides: RepoSettingsEntry[];
  availableRepos: EnrichedRepository[];
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  inheritedHarness: HarnessId;
  inheritedModel: string | undefined;
  inheritedReasoningEffort: string | undefined;
}) {
  const [addingRepo, setAddingRepo] = useState("");

  const overriddenRepos = new Set(overrides.map((o) => o.repo));
  const availableForOverride = availableRepos.filter(
    (r) => !overriddenRepos.has(r.fullName.toLowerCase())
  );

  const handleAdd = async () => {
    if (!addingRepo) return;
    const repository = parseRepositoryFullName(addingRepo);
    if (!repository) return;

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ settings: {} }),
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        setAddingRepo("");
        toast.success("Override added.");
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to add override");
      }
    } catch {
      toast.error("Failed to add override");
    }
  };

  return (
    <div>
      {overrides.length > 0 ? (
        <div className="space-y-2 mb-4">
          {overrides.map((entry) => (
            <RepoOverrideRow
              key={entry.repo}
              entry={entry}
              enabledModelOptions={enabledModelOptions}
              providerConnections={providerConnections}
              inheritedHarness={inheritedHarness}
              inheritedModel={inheritedModel}
              inheritedReasoningEffort={inheritedReasoningEffort}
            />
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground mb-4">
          No repository overrides yet. Add one to customize model behavior per repo.
        </p>
      )}

      <AddRepositoryOverride
        repositories={availableForOverride}
        value={addingRepo}
        onValueChange={setAddingRepo}
        onAdd={handleAdd}
      />
    </div>
  );
}

function RepoOverrideRow({
  entry,
  enabledModelOptions,
  providerConnections,
  inheritedHarness,
  inheritedModel,
  inheritedReasoningEffort,
}: {
  entry: RepoSettingsEntry;
  enabledModelOptions: ModelCategory[];
  providerConnections?: readonly ProviderConnection[];
  inheritedHarness: HarnessId;
  inheritedModel: string | undefined;
  inheritedReasoningEffort: string | undefined;
}) {
  const [harness, setHarness] = useState(entry.settings.harness);
  // A repository's selections replace the global ones as a whole.
  const [authMode, setAuthMode] = useState<"global" | "override">(
    entry.settings.providerSelections !== undefined ? "override" : "global"
  );
  const [providerSelections, setProviderSelections] = useState<ModelProviderSelections>(
    entry.settings.providerSelections ?? {}
  );
  const [model, setModel] = useState(entry.settings.model ?? "");
  const [effort, setEffort] = useState(entry.settings.reasoningEffort ?? "");
  const [allowUserPreferenceOverride, setAllowUserPreferenceOverride] = useState(
    entry.settings.allowUserPreferenceOverride ?? true
  );
  const [allowLabelModelOverride, setAllowLabelModelOverride] = useState(
    entry.settings.allowLabelModelOverride ?? true
  );
  const [emitToolProgressActivities, setEmitToolProgressActivities] = useState(
    entry.settings.emitToolProgressActivities ?? true
  );
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const effectiveHarness = harness ?? inheritedHarness;
  const effectiveModel = model || inheritedModel;
  const effectiveEffort = effort || inheritedReasoningEffort;
  const reasoningConfig = effectiveModel
    ? getHarnessReasoningConfig(effectiveHarness, effectiveModel)
    : undefined;
  const reasoningEfforts = reasoningConfig?.efforts ?? [];
  const visibleReasoningEfforts =
    effort && !reasoningEfforts.some((value) => value === effort)
      ? [effort, ...reasoningEfforts]
      : reasoningEfforts;
  // Only explicit settings block saves; effective cross-level mismatches are
  // shown here and refused at launch.
  const harnessNeedsModel =
    harness !== undefined && getHarnessCapabilities(harness).modelFamilies !== "any";
  const invalidModelSelection =
    (harnessNeedsModel && !model) ||
    (model !== "" &&
      (!isValidModel(model) ||
        (harness !== undefined && shouldClearModelForHarness(harness, model))));
  const mismatch = effectiveModel
    ? checkHarnessCompatibility(
        effectiveHarness,
        getValidModelOrDefault(effectiveModel),
        undefined,
        effectiveEffort,
        providerConnections
      )
    : null;

  const handleHarnessChange = (newHarness: HarnessId | undefined) => {
    setHarness(newHarness);
    setProviderSelections((current) =>
      reconcileProviderSelectionsForHarness(newHarness ?? inheritedHarness, current)
    );
    setDirty(true);

    if (shouldClearModelForHarness(newHarness ?? inheritedHarness, model)) {
      setModel("");
      setEffort("");
    } else if (
      model &&
      effort &&
      !isValidHarnessReasoningEffort(newHarness ?? inheritedHarness, model, effort)
    ) {
      setEffort("");
    }
  };

  const handleModelChange = (newModel: string) => {
    const value = newModel === INHERIT_MODEL_VALUE ? "" : newModel;
    setModel(value);
    setDirty(true);

    if (effort && (!value || !isValidHarnessReasoningEffort(effectiveHarness, value, effort))) {
      setEffort("");
    }
  };

  const handleSave = async () => {
    if (invalidModelSelection) return;
    const repository = parseRepositoryFullName(entry.repo);
    if (!repository) return;
    setSaving(true);
    const settings: LinearBotSettings = {
      allowUserPreferenceOverride,
      allowLabelModelOverride,
      emitToolProgressActivities,
    };
    if (harness) settings.harness = harness;
    if (model) settings.model = model;
    if (effort) settings.reasoningEffort = effort;
    if (authMode === "override")
      settings.providerSelections = providerSelectionsForHarness(
        effectiveHarness,
        providerSelections
      );

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ settings }),
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        setDirty(false);
        toast.success(`Override for ${entry.repo} saved.`);
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to save override");
      }
    } catch {
      toast.error("Failed to save override");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    const repository = parseRepositoryFullName(entry.repo);
    if (!repository) return;

    try {
      const res = await browserApiFetch(
        `${REPO_SETTINGS_KEY}/${encodeRepositoryPathSegments(repository)}`,
        {
          method: "DELETE",
        }
      );

      if (res.ok) {
        mutate(REPO_SETTINGS_KEY);
        toast.success(`Override for ${entry.repo} removed.`);
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to delete override");
      }
    } catch {
      toast.error("Failed to delete override");
    }
  };

  return (
    <div className="grid gap-2 px-4 py-3 border border-border rounded-sm">
      <div className="text-sm font-medium text-foreground">{entry.repo}</div>

      <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2">
        <HarnessSelect
          density="compact"
          value={harness}
          onChange={handleHarnessChange}
          inheritLabel={`Inherit (${getHarnessLabel(inheritedHarness)})`}
        />

        <Select
          value={model || (harnessNeedsModel ? "" : INHERIT_MODEL_VALUE)}
          onValueChange={handleModelChange}
        >
          <SelectTrigger density="compact" aria-label="Model">
            <SelectValue placeholder="Choose a model" />
          </SelectTrigger>
          <SelectContent>
            {!harnessNeedsModel && (
              <SelectItem value={INHERIT_MODEL_VALUE}>Use global model</SelectItem>
            )}
            <UnconnectedModelSelectItem
              model={model}
              harness={effectiveHarness}
              providerConnections={providerConnections}
            />
            {selectableModelOptionsForHarness(
              effectiveHarness,
              enabledModelOptions,
              providerConnections
            ).map((group) => (
              <SelectGroup key={group.category}>
                <SelectLabel>{group.category}</SelectLabel>
                {group.models.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {m.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>

        <Select
          value={effort}
          onValueChange={(v) => {
            setEffort(v);
            setDirty(true);
          }}
          disabled={!reasoningConfig}
        >
          <SelectTrigger density="compact" aria-label="Reasoning effort">
            <SelectValue placeholder="Default effort" />
          </SelectTrigger>
          <SelectContent>
            {visibleReasoningEfforts.map((value) => (
              <SelectItem key={value} value={value}>
                {value}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <label className="flex items-center justify-between px-2 py-1 text-sm border border-border rounded-sm">
          <span>Tool updates</span>
          <Checkbox
            checked={emitToolProgressActivities}
            onCheckedChange={(checked) => {
              setEmitToolProgressActivities(!!checked);
              setDirty(true);
            }}
          />
        </label>
      </div>

      <div className="grid sm:grid-cols-2 gap-2">
        <label className="flex items-center justify-between px-2 py-1 text-sm border border-border rounded-sm">
          <span>User preference override</span>
          <Checkbox
            checked={allowUserPreferenceOverride}
            onCheckedChange={(checked) => {
              setAllowUserPreferenceOverride(!!checked);
              setDirty(true);
            }}
          />
        </label>
        <label className="flex items-center justify-between px-2 py-1 text-sm border border-border rounded-sm">
          <span>Label model override</span>
          <Checkbox
            checked={allowLabelModelOverride}
            onCheckedChange={(checked) => {
              setAllowLabelModelOverride(!!checked);
              setDirty(true);
            }}
          />
        </label>
      </div>

      <div className="grid gap-2">
        <Select
          value={authMode}
          onValueChange={(value: "global" | "override") => {
            setAuthMode(value);
            setDirty(true);
          }}
        >
          <SelectTrigger density="compact" className="w-56" aria-label="Authentication">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="global">Use global authentication</SelectItem>
            <SelectItem value="override">Override authentication</SelectItem>
          </SelectContent>
        </Select>
        {authMode === "override" && (
          <IntegrationProviderAuthFields
            harness={effectiveHarness}
            value={providerSelections}
            disabled={saving}
            description="How each provider authenticates Linear sessions for this repository, in place of the global choice. Default follows the provider's Default connection in Model Providers."
            onChange={(next) => {
              setProviderSelections(next);
              setDirty(true);
            }}
          />
        )}
      </div>

      <div className="flex items-center gap-2">
        <Button size="sm" onClick={handleSave} disabled={saving || !dirty || invalidModelSelection}>
          {saving ? "..." : "Save"}
        </Button>

        <Button variant="destructive" size="sm" onClick={handleDelete}>
          Remove
        </Button>
      </div>

      {invalidModelSelection && (
        <p className="text-xs text-destructive">
          Choose a default model {getHarnessLabel(effectiveHarness)} can run for this repository.
          {harnessNeedsModel &&
            " An explicit restricted harness requires a model at the same level."}
        </p>
      )}
      {!invalidModelSelection && mismatch && (
        <p className="text-xs text-warning">
          {mismatch.message}{" "}
          {mismatch.code === "provider_not_connected"
            ? UNCONNECTED_DEFAULT_CONSEQUENCE
            : "Sessions using this default model will be refused. Choose a compatible model or change the integration harness."}
        </p>
      )}
    </div>
  );
}

function Message({ tone, text }: { tone: "error" | "success"; text: string }) {
  const classes =
    tone === "error"
      ? "mb-4 bg-destructive-muted text-destructive px-4 py-3 border border-destructive-border text-sm rounded-sm"
      : "mb-4 bg-success-muted text-success px-4 py-3 border border-success/20 text-sm rounded-sm";

  return (
    <div className={classes} aria-live="polite">
      {text}
    </div>
  );
}
