import { settingsProxy } from "@/lib/settings-proxy";

export const { GET } = settingsProxy(
  ({ userId }: { userId: string }) => `/members/${encodeURIComponent(userId)}`,
  "member"
);
