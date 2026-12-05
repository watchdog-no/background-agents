"use client";

import type { ModelCategory } from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  getHarnessReasoningConfig,
  isValidHarnessReasoningEffort,
  type HarnessId,
} from "@open-inspect/shared/harnesses";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UnconnectedModelSelectItem } from "./unconnected-model-select-item";
import {
  NoSelectableModelsNotice,
  UnconnectedModelNotice,
} from "@/components/model-provider-connection-notice";
import { selectableModelOptionsForHarness } from "@/lib/session-harness";

/** What a default model from an unconnected provider means for the bots that use it. */
export const UNCONNECTED_DEFAULT_CONSEQUENCE =
  "New sessions fall back to a connected model until it is connected.";

const SYSTEM_DEFAULT_VALUE = "__system_default__";
const MODEL_DEFAULT_VALUE = "__model_default__";

export function ModelReasoningDefaultsFields({
  model,
  harness,
  reasoningEffort,
  enabledModelOptions,
  modelRequired,
  providerConnections,
  onChange,
}: {
  model: string;
  harness: HarnessId;
  reasoningEffort: string;
  /** Every enabled model; the picker offers those the harness can run and reach. */
  enabledModelOptions: ModelCategory[];
  modelRequired: boolean;
  /** Provider connections; undefined while unknown. A saved model the harness can't reach is flagged. */
  providerConnections?: readonly ProviderConnection[];
  onChange: (model: string, reasoningEffort: string) => void;
}) {
  const reasoningConfig = getHarnessReasoningConfig(harness, model);
  const modelOptions = selectableModelOptionsForHarness(
    harness,
    enabledModelOptions,
    providerConnections
  );

  return (
    <div className="mb-4">
      <div className="grid sm:grid-cols-2 gap-3">
        <label className="text-sm">
          <span className="block text-foreground font-medium mb-1">Default model</span>
          <Select
            value={model || (modelRequired ? "" : SYSTEM_DEFAULT_VALUE)}
            onValueChange={(nextModel) => {
              if (nextModel === SYSTEM_DEFAULT_VALUE) {
                onChange("", "");
                return;
              }
              onChange(
                nextModel,
                reasoningEffort &&
                  isValidHarnessReasoningEffort(harness, nextModel, reasoningEffort)
                  ? reasoningEffort
                  : ""
              );
            }}
          >
            <SelectTrigger className="w-full" aria-label="Default model">
              <SelectValue placeholder="Choose a model" />
            </SelectTrigger>
            <SelectContent>
              {!modelRequired && (
                <SelectItem value={SYSTEM_DEFAULT_VALUE}>Use system default</SelectItem>
              )}
              <UnconnectedModelSelectItem
                model={model}
                harness={harness}
                providerConnections={providerConnections}
              />
              {modelOptions.map((group) => (
                <SelectGroup key={group.category}>
                  <SelectLabel>{group.category}</SelectLabel>
                  {group.models.map((option) => (
                    <SelectItem key={option.id} value={option.id}>
                      {option.name}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </Select>
        </label>

        <label className="text-sm">
          <span className="block text-foreground font-medium mb-1">Default reasoning effort</span>
          <Select
            value={reasoningEffort || MODEL_DEFAULT_VALUE}
            onValueChange={(value) => onChange(model, value === MODEL_DEFAULT_VALUE ? "" : value)}
            disabled={!reasoningConfig}
          >
            <SelectTrigger className="w-full" aria-label="Default reasoning effort">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={MODEL_DEFAULT_VALUE}>Use model default</SelectItem>
              {(reasoningConfig?.efforts ?? []).map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      </div>
      {providerConnections && (
        <NoSelectableModelsNotice
          harness={harness}
          enabledModelOptions={enabledModelOptions}
          providerConnections={providerConnections}
          className="mt-2 text-xs text-destructive"
        />
      )}
      <UnconnectedModelNotice
        model={model}
        harness={harness}
        providerConnections={providerConnections}
        consequence={UNCONNECTED_DEFAULT_CONSEQUENCE}
        className="mt-2 text-xs text-warning"
      />
    </div>
  );
}
