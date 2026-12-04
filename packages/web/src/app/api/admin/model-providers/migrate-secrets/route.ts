import { settingsProxy } from "@/lib/settings-proxy";

/** Forwards only `dryRun`: the control plane rejects unknown query parameters. */
export const { POST } = settingsProxy(
  (_params, request) => {
    const dryRun = request.nextUrl.searchParams.get("dryRun");
    return `/admin/model-providers/migrate-secrets${
      dryRun === null ? "" : `?dryRun=${encodeURIComponent(dryRun)}`
    }`;
  },
  "model provider secrets",
  { POST: "migrate provider secrets" }
);
