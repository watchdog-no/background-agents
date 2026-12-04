/**
 * Personal access tokens: credentials a user issues to themselves so a local tool (the MCP server,
 * a script) can call the control plane as them.
 *
 * A token carries an explicit grant of RBAC permissions chosen when it is issued. On every request
 * the token acts with the intersection of that grant and its owner's current permissions, so it
 * can never exceed what its owner may do, and it loses a permission the moment its owner does.
 *
 * The plaintext token exists only in the response to the call that created it and wherever the
 * user pastes it. The control plane stores a SHA-256 hash, so a database read cannot recover a
 * working credential.
 */

import { z } from "zod";
import { PERMISSION_IDS, permissionIdSchema, type PermissionId } from "../rbac";

/**
 * Marks a string as one of ours on sight, so a leaked token is recognizable in a log or a paste
 * and can be revoked without guesswork.
 */
export const PERSONAL_ACCESS_TOKEN_PREFIX = "oi_pat_";

/** Random bytes behind the prefix: 256 bits, hex-encoded. */
export const PERSONAL_ACCESS_TOKEN_RANDOM_BYTES = 32;

/**
 * Leading characters of the secret kept in cleartext for display. Enough to tell two tokens apart
 * in a list, far too few to narrow a brute force.
 */
export const PERSONAL_ACCESS_TOKEN_DISPLAY_CHARS = 6;

const PERSONAL_ACCESS_TOKEN_PATTERN = new RegExp(
  `^${PERSONAL_ACCESS_TOKEN_PREFIX}[0-9a-f]{${PERSONAL_ACCESS_TOKEN_RANDOM_BYTES * 2}}$`
);

/** Whether a string is shaped like a personal access token, before any lookup. */
export function isPersonalAccessTokenFormat(value: string): boolean {
  return PERSONAL_ACCESS_TOKEN_PATTERN.test(value);
}

/**
 * Whether each permission may appear in a token's grant.
 *
 * Exhaustive over `PermissionId`, so adding a permission does not compile until someone decides
 * whether a credential that lives outside the browser may hold it. Tokens are for working with
 * sessions, automations, skills, repositories, and environments. Workspace administration —
 * membership, roles, secrets, integrations, provider accounts, and deployment configuration — is
 * withheld: a long-lived bearer credential is the wrong place for those, and none of them is
 * needed to read or drive work. Withholding a permission later also disables it in every grant
 * that already names it.
 */
export const PERSONAL_ACCESS_TOKEN_GRANTABILITY = {
  "analytics.read": "grantable",
  "automations.create": "grantable",
  "automations.manage.any": "grantable",
  "automations.manage.own": "grantable",
  "automations.read": "grantable",
  "automations.trigger.any": "grantable",
  "automations.trigger.own": "grantable",
  "commit_signing.manage": "withheld",
  "environments.images.manage": "withheld",
  "environments.manage": "withheld",
  "environments.read": "grantable",
  "environments.secrets.manage": "withheld",
  "environments.settings.manage": "withheld",
  "environments.use": "grantable",
  "global_secrets.manage": "withheld",
  "image_builds.read": "grantable",
  "integrations.manage": "withheld",
  "integrations.read": "grantable",
  "mcp_servers.manage": "withheld",
  "mcp_servers.read": "grantable",
  "memories.manage_own": "grantable",
  "models.preferences.manage": "withheld",
  "provider_accounts.manage": "withheld",
  "provider_accounts.read": "grantable",
  "repositories.images.manage": "withheld",
  "repositories.read": "grantable",
  "repositories.secrets.manage": "withheld",
  "repositories.settings.manage": "withheld",
  "repositories.use": "grantable",
  "scm_settings.manage": "withheld",
  "sessions.bulk_archive": "grantable",
  "sessions.collaborate": "grantable",
  "sessions.create": "grantable",
  "sessions.delete": "grantable",
  "sessions.export": "grantable",
  "sessions.lifecycle": "grantable",
  "sessions.read": "grantable",
  "sessions.sandbox_access": "grantable",
  "skill_profiles.manage_own": "grantable",
  "skills.manage": "grantable",
  "skills.read": "grantable",
  "workspace.audit.read": "grantable",
  "workspace.members.manage": "withheld",
  "workspace.members.merge": "withheld",
  "workspace.members.read": "grantable",
  "workspace.personal_access_tokens.manage": "withheld",
  "workspace.roles.read": "grantable",
  "workspace.transfer_ownership": "withheld",
} as const satisfies Record<PermissionId, "grantable" | "withheld">;

/** A permission a personal access token may be granted. */
export type PersonalAccessTokenGrantablePermission = {
  [
    Permission in PermissionId
  ]: (typeof PERSONAL_ACCESS_TOKEN_GRANTABILITY)[Permission] extends "grantable"
    ? Permission
    : never;
}[PermissionId];

/** Whether a permission may appear in a personal access token's grant. */
export function isPersonalAccessTokenGrantable(
  permission: PermissionId
): permission is PersonalAccessTokenGrantablePermission {
  return PERSONAL_ACCESS_TOKEN_GRANTABILITY[permission] === "grantable";
}

/**
 * Whether each grantable permission only reads. Exhaustive, so making a permission grantable does
 * not compile until someone decides which it is. A grant of reads alone can change nothing: it is
 * the read-only choice when issuing a token, and what an MCP client signing in with OAuth is
 * granted unless the user chooses more.
 */
export const PERSONAL_ACCESS_TOKEN_PERMISSION_ACCESS = {
  "analytics.read": "read",
  "automations.create": "write",
  "automations.manage.any": "write",
  "automations.manage.own": "write",
  "automations.read": "read",
  "automations.trigger.any": "write",
  "automations.trigger.own": "write",
  "environments.read": "read",
  "environments.use": "write",
  "image_builds.read": "read",
  "integrations.read": "read",
  "mcp_servers.read": "read",
  "memories.manage_own": "write",
  "provider_accounts.read": "read",
  "repositories.read": "read",
  "repositories.use": "write",
  "sessions.bulk_archive": "write",
  "sessions.collaborate": "write",
  "sessions.create": "write",
  "sessions.delete": "write",
  "sessions.export": "read",
  "sessions.lifecycle": "write",
  "sessions.read": "read",
  "sessions.sandbox_access": "write",
  "skill_profiles.manage_own": "write",
  "skills.manage": "write",
  "skills.read": "read",
  "workspace.audit.read": "read",
  "workspace.members.read": "read",
  "workspace.roles.read": "read",
} as const satisfies Record<PersonalAccessTokenGrantablePermission, "read" | "write">;

/** Whether a permission is grantable and only reads. */
export function isPersonalAccessTokenReadOnlyPermission(
  permission: PermissionId
): permission is PersonalAccessTokenGrantablePermission {
  return (
    isPersonalAccessTokenGrantable(permission) &&
    PERSONAL_ACCESS_TOKEN_PERMISSION_ACCESS[permission] === "read"
  );
}

/**
 * What handing work off to sessions takes: reading, starting, and prompting sessions on the
 * repositories and environments one may use, and listing them to choose from. The consent page's
 * second choice, and what a step-up for finding where a session can start also asks for, so one
 * sign-in covers finding a target and starting the session.
 */
export const PERSONAL_ACCESS_TOKEN_HAND_OFF_PERMISSIONS: readonly PersonalAccessTokenGrantablePermission[] =
  [
    "sessions.read",
    "sessions.create",
    "sessions.collaborate",
    "repositories.read",
    "repositories.use",
    "environments.read",
    "environments.use",
  ];

/** Every permission a token may be granted, in registry order. */
export const PERSONAL_ACCESS_TOKEN_GRANTABLE_PERMISSIONS: readonly PersonalAccessTokenGrantablePermission[] =
  PERMISSION_IDS.filter(isPersonalAccessTokenGrantable);

/**
 * Permissions a token's grant must also include for a permission to take effect.
 *
 * Every route a token can manage skills through answers with skill or repository content, which
 * `skills.read` governs. A role may separate the two, but a token may not: one granted only
 * `skills.manage` would read what its grant deliberately left out.
 *
 * Collaborating on a session, and stopping, archiving, or renaming one, are admitted only past
 * its read check, so `sessions.collaborate` or `sessions.lifecycle` without `sessions.read` would
 * act on some sessions and be refused on others (team-owned and private ones, even under legacy
 * enforcement, and every session under enforced teams). Requiring both makes the grant mean one
 * thing.
 */
export const PERSONAL_ACCESS_TOKEN_GRANT_PREREQUISITES: Partial<
  Record<PersonalAccessTokenGrantablePermission, readonly PersonalAccessTokenGrantablePermission[]>
> = {
  "sessions.collaborate": ["sessions.read"],
  "sessions.lifecycle": ["sessions.read"],
  "skills.manage": ["skills.read"],
};

function prerequisitesOf(permission: PermissionId): readonly PermissionId[] {
  return isPersonalAccessTokenGrantable(permission)
    ? (PERSONAL_ACCESS_TOKEN_GRANT_PREREQUISITES[permission] ?? [])
    : [];
}

/** The first permission in `permissions` whose prerequisites it lacks, or null when none does. */
export function unmetGrantPrerequisite(
  permissions: readonly PermissionId[]
): { permission: PermissionId; requires: PermissionId } | null {
  const present = new Set(permissions);
  for (const permission of permissions) {
    const requires = prerequisitesOf(permission).find((prerequisite) => !present.has(prerequisite));
    if (requires) return { permission, requires };
  }
  return null;
}

/** `permissions` plus the prerequisites each of them needs, in registry order. */
export function withGrantPrerequisites<Permission extends PermissionId>(
  permissions: readonly Permission[]
): PermissionId[] {
  const present = new Set<PermissionId>(permissions);
  for (const permission of permissions) {
    for (const prerequisite of prerequisitesOf(permission)) present.add(prerequisite);
  }
  return PERMISSION_IDS.filter((permission) => present.has(permission));
}

/** `permissions` less every permission whose prerequisites are not also present. */
export function withGrantPrerequisitesMet<Permission extends PermissionId>(
  permissions: readonly Permission[]
): Permission[] {
  let remaining = [...permissions];
  // Dropping one permission can strand another that required it, so repeat until stable.
  for (;;) {
    const present = new Set<PermissionId>(remaining);
    const kept = remaining.filter((permission) =>
      prerequisitesOf(permission).every((prerequisite) => present.has(prerequisite))
    );
    if (kept.length === remaining.length) return kept;
    remaining = kept;
  }
}

export const PERSONAL_ACCESS_TOKEN_NAME_MAX_LENGTH = 100;

/** Bounds on how long a token stays valid, chosen when it is issued. Every token expires. */
export const PERSONAL_ACCESS_TOKEN_MIN_LIFETIME_DAYS = 1;
export const PERSONAL_ACCESS_TOKEN_MAX_LIFETIME_DAYS = 365;

/** How many unrevoked tokens one user may hold, expired ones included until revoked. */
export const PERSONAL_ACCESS_TOKEN_MAX_PER_USER = 50;

/** The non-secret description of a token, safe to list and to log. */
export const personalAccessTokenSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  /** The prefix plus PERSONAL_ACCESS_TOKEN_DISPLAY_CHARS characters, for disambiguation. */
  displayPrefix: z.string(),
  /** The grant chosen at issue time; the token acts with its intersection with the owner's. */
  permissions: z.array(permissionIdSchema),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
  expiresAt: z.number(),
  /**
   * The app the token was issued to by signing in with OAuth, named by its client ID metadata
   * document URL (see oauthClientHost); null for a token made in Settings. Read as null from a
   * control plane that predates it, so a newer web app still lists tokens while the two deploy.
   */
  oauthClientId: z.string().nullable().default(null),
});
export type PersonalAccessToken = z.infer<typeof personalAccessTokenSchema>;

/**
 * A creation response. `token` is present here and nowhere else; no later read returns it. A token
 * created here is never issued to an app, so the response leaves `oauthClientId` out, which also
 * keeps it readable by a web app that predates the field: losing this response loses the secret.
 */
export const createdPersonalAccessTokenSchema = personalAccessTokenSchema
  .omit({ oauthClientId: true })
  .extend({ token: z.string() });
export type CreatedPersonalAccessToken = z.infer<typeof createdPersonalAccessTokenSchema>;

export const createPersonalAccessTokenRequestSchema = z.strictObject({
  name: z.string().trim().min(1).max(PERSONAL_ACCESS_TOKEN_NAME_MAX_LENGTH),
  permissions: z.array(permissionIdSchema).min(1).max(PERMISSION_IDS.length),
  expiresInDays: z
    .number()
    .int()
    .min(PERSONAL_ACCESS_TOKEN_MIN_LIFETIME_DAYS)
    .max(PERSONAL_ACCESS_TOKEN_MAX_LIFETIME_DAYS),
});
export type CreatePersonalAccessTokenRequest = z.infer<
  typeof createPersonalAccessTokenRequestSchema
>;

export const listPersonalAccessTokensResponseSchema = z.strictObject({
  tokens: z.array(personalAccessTokenSchema),
});
export type ListPersonalAccessTokensResponse = z.infer<
  typeof listPersonalAccessTokensResponseSchema
>;

/**
 * The apps members may sign in to with OAuth when none are configured: Claude's hosted apps
 * (claude.ai, Desktop, mobile) and Claude Code, by the URLs of their client ID metadata documents.
 */
export const DEFAULT_OAUTH_CLIENT_IDS: readonly string[] = [
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/claude-code-client-metadata",
];

/** Most apps the API policy may list as able to sign in with OAuth. */
export const OAUTH_CLIENT_IDS_MAX = 20;

const OAUTH_CLIENT_ID_MAX_LENGTH = 2048;

/** Host suffixes that name a machine on a private network rather than a public site. */
const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa"];

/**
 * Whether a hostname names a public site: not an IP address, not a single-label name, and not a
 * private-network name. The control plane fetches a listed client's document, so a listed URL must
 * not point it at its own network.
 */
function isPublicHostname(hostname: string): boolean {
  if (hostname.startsWith("[") || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) return false;
  if (!hostname.includes(".") || hostname === "localhost") return false;
  return !PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

/**
 * Whether a string can name an OAuth client by its client ID metadata document: an HTTPS URL on a
 * public hostname with a path, no fragment, no credentials, and no dot segments, written exactly as
 * a URL parser would write it back, so a client ID compares by plain string equality.
 */
export function isOAuthClientIdUrl(value: string): boolean {
  if (value.length > OAUTH_CLIENT_ID_MAX_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.href === value &&
    url.pathname !== "/" &&
    url.hash === "" &&
    !value.includes("#") &&
    url.username === "" &&
    url.password === "" &&
    isPublicHostname(url.hostname) &&
    !/\/\.{1,2}(\/|$)/.test(url.pathname)
  );
}

/**
 * The host serving an app's client ID metadata document: how consent and token lists name the app,
 * rather than the name its document gives itself. The id itself when it is not a URL.
 */
export function oauthClientHost(clientId: string): string {
  try {
    return new URL(clientId).host;
  } catch {
    return clientId;
  }
}

const oauthClientIdsSchema = z
  .array(
    z.string().refine(isOAuthClientIdUrl, {
      message: "An app is named by the HTTPS URL of its client ID metadata document",
    })
  )
  .max(OAUTH_CLIENT_IDS_MAX)
  .refine((ids) => new Set(ids).size === ids.length, { message: "An app is listed twice" });

/**
 * The workspace's rules for personal access tokens, set by holders of
 * `workspace.personal_access_tokens.manage`. They apply to existing tokens at once, not only to new
 * ones: disabling refuses every token, a lower lifetime cap expires older tokens early, and a
 * narrower permission ceiling narrows every grant.
 */
export const personalAccessTokenPolicySchema = z.strictObject({
  enabled: z.boolean(),
  /**
   * Whether the hosted MCP server at `/mcp` serves requests. Tokens still work against the API
   * directly when it is off. Optional on a write, where omitting it keeps the stored value, so a
   * client that predates it cannot turn it back on by saving the rest of the policy.
   */
  mcpEnabled: z.boolean().optional(),
  /**
   * Whether apps may sign in with OAuth, which issues them tokens. Independent of `mcpEnabled`:
   * an app may sign in to use the API without MCP. MCP clients sign in with it, though, so it is
   * on whenever MCP clients are allowed (see personalAccessTokenOAuthSignInEnabled). Optional on a
   * write, like `mcpEnabled`.
   */
  oauthEnabled: z.boolean().optional(),
  /**
   * The apps members may sign in to with OAuth, each named by its client ID metadata document URL.
   * Null: DEFAULT_OAUTH_CLIENT_IDS. Optional on a write, like `mcpEnabled`.
   */
  oauthClientIds: oauthClientIdsSchema.nullable().optional(),
  /** Days a token may live, counted from issue. Null: PERSONAL_ACCESS_TOKEN_MAX_LIFETIME_DAYS. */
  maxLifetimeDays: z
    .number()
    .int()
    .min(PERSONAL_ACCESS_TOKEN_MIN_LIFETIME_DAYS)
    .max(PERSONAL_ACCESS_TOKEN_MAX_LIFETIME_DAYS)
    .nullable(),
  /** Permissions a token may hold at all. Null: every grantable permission. */
  allowedPermissions: z.array(permissionIdSchema).nullable(),
});
export type PersonalAccessTokenPolicy = z.infer<typeof personalAccessTokenPolicySchema>;

/** The policy as administrators edit it: the rules plus the revision an update must name. */
export const personalAccessTokenPolicySnapshotSchema = personalAccessTokenPolicySchema.extend({
  mcpEnabled: z.boolean(),
  oauthEnabled: z.boolean(),
  oauthClientIds: oauthClientIdsSchema.nullable(),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().nullable(),
  updatedByUserId: z.string().nullable(),
});
export type PersonalAccessTokenPolicySnapshot = z.infer<
  typeof personalAccessTokenPolicySnapshotSchema
>;

/** The longest lifetime, in days, the policy allows a token. */
export function personalAccessTokenMaxLifetimeDays(policy: PersonalAccessTokenPolicy): number {
  return policy.maxLifetimeDays ?? PERSONAL_ACCESS_TOKEN_MAX_LIFETIME_DAYS;
}

/**
 * Whether the policy lets apps sign in with OAuth: tokens are on, and OAuth sign-in is allowed or
 * MCP clients are, since they sign in with it. A field the policy omits counts as on.
 */
export function personalAccessTokenOAuthSignInEnabled(policy: PersonalAccessTokenPolicy): boolean {
  return policy.enabled && (policy.oauthEnabled !== false || policy.mcpEnabled !== false);
}

/** The apps the policy lets members sign in to with OAuth. */
export function personalAccessTokenOAuthClientIds(
  policy: PersonalAccessTokenPolicy
): readonly string[] {
  return policy.oauthClientIds ?? DEFAULT_OAUTH_CLIENT_IDS;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * When a token stops working: its own expiry, or sooner when the policy caps lifetimes below it.
 * Authentication refuses a token from this moment, and token lists show it as the expiry.
 */
export function personalAccessTokenEffectiveExpiry(
  token: { readonly createdAt: number; readonly expiresAt: number },
  policy: PersonalAccessTokenPolicy
): number {
  return Math.min(
    token.expiresAt,
    token.createdAt + personalAccessTokenMaxLifetimeDays(policy) * MS_PER_DAY
  );
}

/** Whether the policy lets a token hold a permission. Withheld permissions are never allowed. */
export function personalAccessTokenPolicyAllows(
  policy: PersonalAccessTokenPolicy,
  permission: PermissionId
): boolean {
  return (
    isPersonalAccessTokenGrantable(permission) &&
    (policy.allowedPermissions === null || policy.allowedPermissions.includes(permission))
  );
}

/** A token as administrators see it: who owns it, and nothing secret. */
export const workspacePersonalAccessTokenSchema = personalAccessTokenSchema.extend({
  owner: z.strictObject({
    userId: z.string(),
    displayName: z.string().nullable(),
    email: z.string().nullable(),
  }),
});
export type WorkspacePersonalAccessToken = z.infer<typeof workspacePersonalAccessTokenSchema>;

export const listWorkspacePersonalAccessTokensResponseSchema = z.strictObject({
  tokens: z.array(workspacePersonalAccessTokenSchema),
  nextCursor: z.string().nullable(),
});
export type ListWorkspacePersonalAccessTokensResponse = z.infer<
  typeof listWorkspacePersonalAccessTokensResponseSchema
>;

/** Stable codes for refusals of a creation request, beyond schema validation. */
export const PERSONAL_ACCESS_TOKEN_ERROR_CODES = {
  /** A requested permission is withheld from tokens. */
  permissionNotGrantable: "permission_not_grantable",
  /** A requested permission is not one the issuing user currently holds. */
  permissionNotHeld: "permission_not_held",
  /** A requested permission's PERSONAL_ACCESS_TOKEN_GRANT_PREREQUISITES are not also requested. */
  prerequisiteMissing: "permission_prerequisite_missing",
  /** The user already holds PERSONAL_ACCESS_TOKEN_MAX_PER_USER tokens. */
  limitReached: "personal_access_token_limit_reached",
  /** The workspace policy has turned personal access tokens off. */
  disabled: "personal_access_tokens_disabled",
  /** A requested permission is outside the workspace policy's ceiling. */
  permissionNotAllowed: "permission_not_allowed_by_policy",
  /** The requested lifetime exceeds the workspace policy's maximum. */
  lifetimeExceedsPolicy: "lifetime_exceeds_policy",
  /** The workspace policy changed while the token was being issued; nothing was issued. */
  policyChanged: "personal_access_token_policy_changed",
} as const;
