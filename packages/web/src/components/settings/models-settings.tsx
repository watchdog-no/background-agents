"use client";

import { toast } from "sonner";
import { MODEL_OPTIONS, type ValidModel } from "@open-inspect/shared/models";
import { useEnabledModels } from "@/hooks/use-enabled-models";
import { getHarnessLabel } from "@open-inspect/shared/harnesses";
import { subscriptionNoun } from "@/lib/credential-copy";
import { apiKeyCredentialName } from "@open-inspect/shared/model-providers";
import {
  ModelProvidersSettingsLink,
  harnessesReachingModel,
  unconnectedModelProviderForAnyHarness,
} from "@/components/model-provider-connection-notice";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";

export function ModelsSettings() {
  const {
    enabledModels: storedEnabledModels,
    providerConnections,
    loading,
    error,
    saving,
    updateModels,
  } = useEnabledModels();
  const enabledModels = new Set(storedEnabledModels);
  // This tab has no harness: a model counts as connected when some harness that runs it can use
  // its provider's connection (an API key, or a subscription that harness accepts). A model no
  // harness can reach cannot be selected anywhere. It stays listed so it can be found, but it can
  // only be switched off until its provider is connected.
  const providerConnected = (modelId: ValidModel) =>
    unconnectedModelProviderForAnyHarness(modelId, providerConnections) === null;

  const toggleModel = (modelId: ValidModel) => {
    const enabled = !enabledModels.has(modelId);
    if (enabled && !providerConnected(modelId)) return;
    if (!enabled && enabledModels.size <= 1) return;
    void savePreferences([{ modelId, enabled }]);
  };

  const toggleCategory = (category: (typeof MODEL_OPTIONS)[number], enable: boolean) => {
    const next = new Set(enabledModels);
    for (const model of category.models) {
      if (enable) {
        if (providerConnected(model.id)) next.add(model.id);
      } else {
        next.delete(model.id);
      }
    }
    if (next.size === 0) return;
    void savePreferences(
      category.models.map((model) => ({ modelId: model.id, enabled: next.has(model.id) }))
    );
  };

  const savePreferences = async (changes: Parameters<typeof updateModels>[0]) => {
    try {
      await updateModels(changes);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save preferences");
    }
  };

  if (loading) {
    return <ModelsSettingsSkeleton />;
  }

  if (error) {
    return (
      <p role="alert" className="text-sm text-destructive">
        Unable to load model preferences. Please reload to try again.
      </p>
    );
  }

  return (
    <div>
      <h2 className="text-xl font-semibold text-foreground mb-1">Enabled Models</h2>
      <p className="text-sm text-muted-foreground mb-6">
        Choose which models appear in the model selector across the web UI and Slack bot. Only
        models from a connected provider can be selected; connect providers in{" "}
        <ModelProvidersSettingsLink />. Changes are saved automatically.
      </p>

      <div className="space-y-6">
        {MODEL_OPTIONS.map((group) => {
          const connectedModels = group.models.filter((m) => providerConnected(m.id));
          const allEnabled =
            connectedModels.length > 0
              ? connectedModels.every((m) => enabledModels.has(m.id))
              : group.models.some((m) => enabledModels.has(m.id));
          const showCategoryToggle =
            connectedModels.length > 0 || group.models.some((m) => enabledModels.has(m.id));

          return (
            <div key={group.category}>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-medium text-foreground uppercase tracking-wider">
                  {group.category}
                </h3>
                {showCategoryToggle && (
                  <Button
                    type="button"
                    variant="subtle"
                    size="xs"
                    onClick={() => toggleCategory(group, !allEnabled)}
                    className="text-accent hover:text-accent/80"
                  >
                    {allEnabled ? "Disable all" : "Enable all"}
                  </Button>
                )}
              </div>
              <div className="space-y-2">
                {group.models.map((model) => {
                  const isEnabled = enabledModels.has(model.id);
                  const missingProvider = unconnectedModelProviderForAnyHarness(
                    model.id,
                    providerConnections
                  );
                  // Connected by a subscription only some harnesses can use (a Claude
                  // subscription runs Anthropic models on Claude Agent, not on OpenCode).
                  const onlyOn = missingProvider
                    ? null
                    : harnessesReachingModel(model.id, providerConnections);
                  return (
                    <div
                      key={model.id}
                      className={`flex items-center justify-between gap-3 px-4 py-3 border border-border transition ${missingProvider ? "bg-muted/30" : "hover:bg-muted/50"}`}
                    >
                      <label
                        htmlFor={`model-toggle-${model.id}`}
                        className={`min-w-0 flex-1 ${missingProvider ? "cursor-default" : "cursor-pointer"}`}
                      >
                        <span
                          className={`text-sm font-medium ${missingProvider ? "text-muted-foreground" : "text-foreground"}`}
                        >
                          {model.name}
                        </span>
                        <span className="text-sm text-muted-foreground ml-2">
                          {model.description}
                        </span>
                      </label>
                      {missingProvider && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {missingProvider.subscriptionOnly
                            ? `${missingProvider.displayName} ${apiKeyCredentialName(missingProvider.id)} needed: no harness that runs this model can use the ${subscriptionNoun(missingProvider.id)}`
                            : `${missingProvider.displayName} not connected`}{" "}
                          ·{" "}
                          <ModelProvidersSettingsLink>
                            {missingProvider.subscriptionOnly
                              ? `Add ${apiKeyCredentialName(missingProvider.id)}`
                              : "Connect provider"}
                          </ModelProvidersSettingsLink>
                        </span>
                      )}
                      {onlyOn && (
                        <span className="shrink-0 text-xs text-muted-foreground">
                          Subscription only: runs on {onlyOn.map(getHarnessLabel).join(", ")} ·{" "}
                          <ModelProvidersSettingsLink>
                            Add API key for all harnesses
                          </ModelProvidersSettingsLink>
                        </span>
                      )}
                      <Switch
                        id={`model-toggle-${model.id}`}
                        checked={isEnabled}
                        // Switching an unconnected model off stays possible, to tidy the list.
                        disabled={missingProvider !== null && !isEnabled}
                        onCheckedChange={() => toggleModel(model.id)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <p role="status" className="mt-6 text-sm text-muted-foreground">
        {saving ? "Saving..." : ""}
      </p>
    </div>
  );
}

/** Mirrors the loaded list; the model catalog is static, so every group and row is known. */
function ModelsSettingsSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading model preferences"
      className="animate-pulse motion-reduce:animate-none"
    >
      <div className="h-5 w-40 bg-muted rounded mt-1 mb-2" />
      <div className="mb-6 py-0.5">
        <div className="h-4 w-11/12 bg-muted rounded" />
      </div>

      <div className="space-y-6">
        {MODEL_OPTIONS.map((group) => (
          <div key={group.category}>
            <div className="flex items-center justify-between mb-3">
              <div className="h-4 w-28 bg-muted rounded" />
              <div className="h-6 w-16 bg-muted rounded" />
            </div>
            <div className="space-y-2">
              {group.models.map((model) => (
                <div
                  key={model.id}
                  className="flex items-center justify-between px-4 py-3 border border-border"
                >
                  <div className="h-4 w-64 max-w-[70%] bg-muted rounded my-1" />
                  <div className="h-5 w-9 shrink-0 bg-muted rounded-full" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
