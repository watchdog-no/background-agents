import { getModelProvider } from "@open-inspect/shared/model-providers";
import { providerAccountSettingsProxy } from "@/lib/provider-account-proxy";

type Params = { provider: string };
const { PUT, DELETE } = providerAccountSettingsProxy<Params>(
  ({ provider }) => `/model-provider-account-defaults/${encodeURIComponent(provider)}`,
  "provider account default",
  ({ provider }) => getModelProvider(provider) !== undefined
);

export { DELETE, PUT };
