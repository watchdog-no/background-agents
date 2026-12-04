import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { POST } = modelProviderApiKeyProxy<{ provider: string; keyId: string }>(
  ({ keyId }) => `/api-keys/${encodeURIComponent(keyId)}/verify`,
  "provider API key verification"
);

export { POST };
