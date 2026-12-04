import { providerAccountSettingsProxy } from "@/lib/provider-account-proxy";
import { getModelProvider } from "@open-inspect/shared/model-providers";

type Params = { provider: string };
const { PUT } = providerAccountSettingsProxy<Params>(
  ({ provider }) => `/model-provider-account-defaults/${encodeURIComponent(provider)}/api-key`,
  "provider default API key",
  ({ provider }) => getModelProvider(provider) !== undefined
);

export { PUT };
