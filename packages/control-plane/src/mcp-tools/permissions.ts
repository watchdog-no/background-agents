/**
 * What the hosted MCP tools ask a token for: the helpers a tool uses to state the permissions a
 * call needs, and the read scopes the tools use, for OAuth sign-in to ask for first.
 *
 * Kept apart from the tool registry so the authorization server can learn the tools' reads without
 * depending on the tools themselves. `tools.test.ts` checks TOOL_READ_SCOPES against the registry.
 */

import type { PermissionId } from "@open-inspect/shared/rbac";
import type { PersonalAccessTokenGrantablePermission } from "@open-inspect/shared/types/personal-access-tokens";
import { z } from "zod";

/**
 * The permissions a tool call needs (`needed`), and, when the token could not look up all of
 * them, what would let it (`lookUp`): asked for only if the user can grant it, so the next call
 * can look and ask again.
 */
export interface ToolNeeds {
  readonly needed: readonly PermissionId[];
  readonly lookUp: readonly PermissionId[];
  /**
   * What a challenge for this call also asks for, where the user can grant it: what the step the
   * call prepares for will need, so one sign-in covers both. Never a reason to challenge by itself.
   */
  readonly alongside?: readonly PermissionId[];
}

/** A call that needs nothing beyond its tool's own scopes. */
export const NO_FURTHER_NEEDS: ToolNeeds = { needed: [], lookUp: [] };

/**
 * The read permissions of the tools a read-only connection can use, those that need nothing but
 * reads, in registry order: what a client signing in with OAuth is first asked for. The discovery
 * tools read too, but only to choose where a new session goes, so they need `sessions.create`
 * and are asked for at step-up, when the user decides to start one.
 */
export const TOOL_READ_SCOPES: readonly PersonalAccessTokenGrantablePermission[] = [
  "analytics.read",
  "automations.read",
  "sessions.read",
  "skills.read",
];

/** Permissions as a sentence lists them: `a`, `a and b`, `a, b, and c`. */
export function listed(permissions: readonly string[]): string {
  if (permissions.length <= 2) return permissions.join(" and ");
  return `${permissions.slice(0, -1).join(", ")}, and ${permissions.at(-1)}`;
}

/** What step-up needs of an automation: whether it targets repositories, environments, or both. */
export const automationTargetsSchema = z.object({
  automation: z.object({
    repositories: z.array(z.unknown()),
    environmentIds: z.array(z.string()),
  }),
});

/** The permission a target needs: using a repository, or an environment. */
export function targetUse(target: {
  repository: boolean;
  environment: boolean;
}): PersonalAccessTokenGrantablePermission[] {
  return [
    ...(target.repository ? (["repositories.use"] as const) : []),
    ...(target.environment ? (["environments.use"] as const) : []),
  ];
}
