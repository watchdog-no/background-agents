import { env } from "cloudflare:test";
import type { ModelProviderId } from "@open-inspect/shared/model-providers";
import { createProviderApiKeyIfAbsent } from "../../src/db/provider-api-keys";

/**
 * Connect a provider by API key, as Settings › Model Providers does. Sessions, automations and
 * integration defaults may only use models whose provider is connected.
 */
export async function connectProviderApiKey(
  provider: ModelProviderId,
  fields: Record<string, string> = {}
): Promise<void> {
  await createProviderApiKeyIfAbsent(
    env.DB,
    env,
    provider,
    Object.keys(fields).length > 0 ? fields : { NOOP_API_KEY: "integration-noop-key" },
    { userId: null }
  );
}

/**
 * The baseline every integration test file starts from, and `cleanD1Tables()` restores: the noop
 * test provider (enabled by ENABLE_NOOP_PROVIDER in vitest.integration.config.ts) is connected, so
 * `TEST_MODELS` are selectable. Tests about connection status disconnect it themselves.
 */
export async function connectNoopProvider(): Promise<void> {
  await connectProviderApiKey("noop");
}
