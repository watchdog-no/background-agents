"use client";

import type { HarnessId } from "@open-inspect/shared/harnesses";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import { SelectItem } from "@/components/ui/select";
import {
  unconnectedModelLabel,
  unconnectedModelProvider,
} from "@/components/model-provider-connection-notice";

/**
 * A disabled option for a saved model whose provider is not connected. Pickers list only
 * selectable models, so without it the trigger would go blank and hide the saved value; with it
 * the trigger reads e.g. "claude sonnet (Anthropic not connected)" and the value is kept.
 */
export function UnconnectedModelSelectItem({
  model,
  harness,
  providerConnections,
}: {
  model: string;
  harness: HarnessId;
  providerConnections: readonly ProviderConnection[] | undefined;
}) {
  const provider = unconnectedModelProvider(model, harness, providerConnections);
  if (!provider) return null;
  return (
    <SelectItem value={model} disabled>
      {unconnectedModelLabel(model, provider)}
    </SelectItem>
  );
}
