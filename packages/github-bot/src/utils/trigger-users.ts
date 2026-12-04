import type { ResolvedGitHubConfig } from "./integration-config";

/**
 * Whether the sender is named in `additionalTriggerUsers` and so passes the write-access gate
 * without a GitHub permission check. Always false under an explicit `allowedTriggerUsers`
 * allowlist, which is the complete list.
 */
export function isAdditionalTriggerUser(
  config: Pick<ResolvedGitHubConfig, "allowedTriggerUsers" | "additionalTriggerUsers">,
  login: string
): boolean {
  const normalized = login.toLowerCase();
  return (
    config.allowedTriggerUsers === null &&
    config.additionalTriggerUsers.some((u) => u.toLowerCase() === normalized)
  );
}
