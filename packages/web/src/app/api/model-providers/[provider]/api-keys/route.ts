import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { POST } = modelProviderApiKeyProxy("/api-keys", "provider API keys");

export { POST };
