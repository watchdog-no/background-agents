import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { POST } = modelProviderApiKeyProxy("/api-keys/verify", "provider API key verification");

export { POST };
