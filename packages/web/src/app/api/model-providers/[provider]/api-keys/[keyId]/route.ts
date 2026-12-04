import { modelProviderApiKeyProxy } from "@/lib/model-provider-proxy";

const { PATCH, DELETE } = modelProviderApiKeyProxy<{ provider: string; keyId: string }>(
  ({ keyId }) => `/api-keys/${encodeURIComponent(keyId)}`,
  "provider API key"
);

export { PATCH, DELETE };
