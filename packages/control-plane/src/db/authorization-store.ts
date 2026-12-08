import {
  BUILT_IN_ROLE_REGISTRY,
  builtInRoleKeySchema,
  roleReferenceSchema,
  type BuiltInRoleKey,
  type PermissionId,
  type RoleReference,
  type WorkspaceMember,
  type WorkspaceMemberDetail,
  workspaceMemberDetailSchema,
  workspaceMemberSchema,
} from "@open-inspect/shared/rbac";
import type { AuditOperationAction } from "@open-inspect/shared/types/audit-events";
import { z } from "zod";
import { rolePermissionPredicate } from "../authorization/permission-sql";
import type { SqlDatabase, SqlStatement } from "./sql-database";

const OWNER_ROLE_ID = BUILT_IN_ROLE_REGISTRY.owner.id;

const effectiveRowSchema = z.object({
  user_id: z.string(),
  suspended_at: z.number().nullable(),
  role_id: z.string().nullable(),
  role_key: builtInRoleKeySchema.nullable(),
  role_name: z.string().nullable(),
});

type EffectiveRow = z.infer<typeof effectiveRowSchema>;

const countValueSchema = z
  .union([z.number(), z.string().regex(/^\d+$/)])
  .transform((value) => Number(value))
  .pipe(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER));

const roleRowSchema = z.object({
  id: z.string(),
  key: builtInRoleKeySchema.nullable(),
  name: z.string(),
  description: z.string().nullable(),
  assignment_count: countValueSchema,
});

type RoleRow = z.infer<typeof roleRowSchema>;

const memberRowSchema = z.object({
  user_id: z.string(),
  display_name: z.string().nullable(),
  email: z.string().nullable(),
  suspended_at: z.number().nullable(),
  role_id: z.string(),
  role_key: builtInRoleKeySchema.nullable(),
  role_name: z.string(),
});

type MemberRow = z.infer<typeof memberRowSchema>;

const memberProviderRowSchema = z.object({
  user_id: z.string(),
  provider: z.string().min(1),
});

type MemberProviderRow = z.infer<typeof memberProviderRowSchema>;

const providerOnlyRowSchema = z.object({
  provider: z.string().min(1),
});

type ProviderOnlyRow = z.infer<typeof providerOnlyRowSchema>;

const memberDetailRowSchema = memberRowSchema.extend({
  email_verified: z.union([z.literal(0), z.literal(1)]),
  avatar_url: z.string().nullable(),
  created_at: z.number().int().nonnegative(),
  updated_at: z.number().int().nonnegative(),
});

type MemberDetailRow = z.infer<typeof memberDetailRowSchema>;

const memberIdentityDetailRowSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  provider_user_id: z.string().min(1),
  provider_login: z.string().nullable(),
  provider_email: z.string().nullable(),
  created_at: z.number().int().nonnegative(),
});

type MemberIdentityDetailRow = z.infer<typeof memberIdentityDetailRowSchema>;

const memberTeamMembershipRowSchema = z.object({
  team_id: z.string().min(1),
  team_name: z.string().min(1),
  team_slug: z.string().min(1),
  role: z.enum(["lead", "member"]),
  archived_at: z.number().int().nonnegative().nullable(),
  created_at: z.number().int().nonnegative(),
});

type MemberTeamMembershipRow = z.infer<typeof memberTeamMembershipRowSchema>;

const memberRecordCountsRowSchema = z.object({
  sessions: countValueSchema,
  shared_sessions: countValueSchema,
  automations: countValueSchema,
  memories: countValueSchema,
  skill_profiles: countValueSchema,
  scm_tokens: countValueSchema,
  model_provider_connections: countValueSchema,
  active_browser_sessions: countValueSchema,
  personal_access_tokens: countValueSchema,
});

type MemberRecordCountsRow = z.infer<typeof memberRecordCountsRowSchema>;

/** Persistence view of a user's assignment and suspension state before grants are resolved. */
export interface EffectiveAuthorizationRecord {
  userId: string;
  suspendedAt: number | null;
  role: RoleReference | null;
}

/** Persistence view of a role and the number of users currently assigned to it. */
export type AuthorizationRoleRecord = RoleReference & {
  description: string | null;
  assignmentCount: number;
};

interface AuditInput {
  requestId: string;
  actorUserId: string;
  action: AuditOperationAction;
  resourceType: string;
  resourceId?: string | null;
  targetUserId?: string | null;
  reasonCode: string;
  noOpReasonCode: string;
  occurredAt: number;
  metadata: (applied: SqlCondition) => SqlCondition;
}

interface SqlCondition {
  sql: string;
  values: unknown[];
}

function userIsOwner(userId: string): SqlCondition {
  return {
    sql: `EXISTS (
      SELECT 1 FROM user_role_assignments assignment
      WHERE assignment.user_id = ? AND assignment.role_id = ?
    )`,
    values: [userId, OWNER_ROLE_ID],
  };
}

function anotherUnsuspendedOwner(targetUserId: string): SqlCondition {
  return {
    sql: `EXISTS (
      SELECT 1 FROM users other_user
      JOIN user_role_assignments other_assignment ON other_assignment.user_id = other_user.id
      WHERE other_assignment.role_id = ? AND other_user.suspended_at IS NULL
        AND other_user.id <> ?
    )`,
    values: [OWNER_ROLE_ID, targetUserId],
  };
}

/** Result of an atomic RBAC mutation after authorization and invariant checks. */
export type AuthorizationMutationOutcome =
  | { status: "applied" }
  | { status: "no_op" }
  | { status: "actor_authorization_changed" }
  | { status: "role_not_found" }
  | { status: "member_not_found" }
  | { status: "conflict" };

type NotFoundStatus = Extract<
  AuthorizationMutationOutcome["status"],
  "role_not_found" | "member_not_found"
>;

function toRoleReference(id: string, key: BuiltInRoleKey | null, name: string): RoleReference {
  return roleReferenceSchema.parse({ id, key, name });
}

function toEffectiveAuthorizationRecord(row: EffectiveRow): EffectiveAuthorizationRecord {
  return {
    userId: row.user_id,
    suspendedAt: row.suspended_at,
    role:
      row.role_id && row.role_name
        ? toRoleReference(row.role_id, row.role_key, row.role_name)
        : null,
  };
}

function parseEffectiveRow(row: unknown): EffectiveRow {
  const parsed = effectiveRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization row");
}

function parseRoleRow(row: unknown): RoleRow {
  const parsed = roleRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization role row");
}

function parseMemberRow(row: unknown): MemberRow {
  const parsed = memberRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member row");
}

function parseMemberProviderRow(row: unknown): MemberProviderRow {
  const parsed = memberProviderRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member provider row");
}

function parseProviderOnlyRow(row: unknown): ProviderOnlyRow {
  const parsed = providerOnlyRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member provider row");
}

function parseMemberDetailRow(row: unknown): MemberDetailRow {
  const parsed = memberDetailRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member detail row");
}

function parseMemberIdentityDetailRow(row: unknown): MemberIdentityDetailRow {
  const parsed = memberIdentityDetailRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member identity row");
}

function parseMemberTeamMembershipRow(row: unknown): MemberTeamMembershipRow {
  const parsed = memberTeamMembershipRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member team row");
}

function parseMemberRecordCountsRow(row: unknown): MemberRecordCountsRow {
  const parsed = memberRecordCountsRowSchema.safeParse(row);
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member counts row");
}

function toRoleRecord(row: RoleRow): AuthorizationRoleRecord {
  return {
    ...toRoleReference(row.id, row.key, row.name),
    description: row.description,
    assignmentCount: Number(row.assignment_count),
  };
}

function toMember(row: MemberRow, connectedProviders: string[]): WorkspaceMember {
  const parsed = workspaceMemberSchema.safeParse({
    userId: row.user_id,
    displayName: row.display_name,
    email: row.email,
    suspendedAt: row.suspended_at,
    role: toRoleReference(row.role_id, row.role_key, row.role_name),
    connectedProviders,
  });
  if (parsed.success) return parsed.data;
  throw new Error("Malformed persisted authorization member row");
}

/** Persists RBAC reads and authorization-guarded, audited member mutations. */
export class AuthorizationStore {
  /** Creates a store using the workspace's SQL database. */
  constructor(private readonly db: SqlDatabase) {}

  /** Loads assignment and suspension state without resolving the role's permissions. */
  async getEffectiveAuthorization(userId: string): Promise<EffectiveAuthorizationRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT u.id AS user_id, u.suspended_at,
                r.id AS role_id, r.key AS role_key, r.name AS role_name
         FROM users u
         LEFT JOIN user_role_assignments ura ON ura.user_id = u.id
         LEFT JOIN roles r ON r.id = ura.role_id
         WHERE u.id = ?`
      )
      .bind(userId)
      .first<unknown>();
    return row ? toEffectiveAuthorizationRecord(parseEffectiveRow(row)) : null;
  }

  /** Loads raw custom-role grants for policy-layer validation against the registry. */
  async getCustomRolePermissions(roleId: string): Promise<string[]> {
    const result = await this.db
      .prepare(
        "SELECT permission_id FROM role_permissions WHERE role_id = ? ORDER BY permission_id"
      )
      .bind(roleId)
      .all<{ permission_id: string }>();
    return result.results.map((row) => row.permission_id);
  }

  /** Lists built-in and custom roles with current assignment counts. */
  async listRoles(): Promise<AuthorizationRoleRecord[]> {
    const result = await this.db
      .prepare(
        `SELECT r.id, r.key, r.name, r.description,
                COUNT(ura.user_id) AS assignment_count
         FROM roles r
         LEFT JOIN user_role_assignments ura ON ura.role_id = r.id
         GROUP BY r.id
         ORDER BY r.is_system DESC, r.normalized_name ASC`
      )
      .all<unknown>();
    return result.results.map((row) => toRoleRecord(parseRoleRow(row)));
  }

  /** Loads a role and its assignment count, or null when absent. */
  async getRole(roleId: string): Promise<AuthorizationRoleRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT r.id, r.key, r.name, r.description,
                COUNT(ura.user_id) AS assignment_count
         FROM roles r
         LEFT JOIN user_role_assignments ura ON ura.role_id = r.id
         WHERE r.id = ? GROUP BY r.id`
      )
      .bind(roleId)
      .first<unknown>();
    return row ? toRoleRecord(parseRoleRow(row)) : null;
  }

  /** Lists users with role assignments; unassigned users are intentionally excluded. */
  async listMembers(): Promise<WorkspaceMember[]> {
    const [memberResult, providerResult] = await this.db.batch<unknown>([
      this.db.prepare(
        `SELECT u.id AS user_id, u.display_name, u.email, u.suspended_at,
                r.id AS role_id, r.key AS role_key, r.name AS role_name
         FROM users u
         JOIN user_role_assignments ura ON ura.user_id = u.id
         JOIN roles r ON r.id = ura.role_id
         ORDER BY COALESCE(u.display_name, u.email, u.id) COLLATE NOCASE`
      ),
      this.db.prepare(
        `SELECT DISTINCT ui.user_id, ui.provider
         FROM user_identities ui
         JOIN user_role_assignments ura ON ura.user_id = ui.user_id
         ORDER BY ui.provider ASC`
      ),
    ]);
    const providersByUser = new Map<string, string[]>();
    for (const raw of providerResult.results) {
      const row = parseMemberProviderRow(raw);
      const list = providersByUser.get(row.user_id);
      if (list) list.push(row.provider);
      else providersByUser.set(row.user_id, [row.provider]);
    }
    return memberResult.results.map((raw) => {
      const row = parseMemberRow(raw);
      return toMember(row, providersByUser.get(row.user_id) ?? []);
    });
  }

  /** Loads one assigned member, or null when the user is absent or unassigned. */
  async getMember(userId: string): Promise<WorkspaceMember | null> {
    const [memberResult, providerResult] = await this.db.batch<unknown>([
      this.db
        .prepare(
          `SELECT u.id AS user_id, u.display_name, u.email, u.suspended_at,
                  r.id AS role_id, r.key AS role_key, r.name AS role_name
           FROM users u
           JOIN user_role_assignments ura ON ura.user_id = u.id
           JOIN roles r ON r.id = ura.role_id
           WHERE u.id = ?`
        )
        .bind(userId),
      this.db
        .prepare(
          `SELECT DISTINCT provider FROM user_identities
           WHERE user_id = ?
           ORDER BY provider ASC`
        )
        .bind(userId),
    ]);
    const raw = memberResult.results[0];
    if (!raw) return null;
    const providers = providerResult.results.map((row) => parseProviderOnlyRow(row).provider);
    return toMember(parseMemberRow(raw), providers);
  }

  /** Loads full profile, identity, team, and record-count details for one assigned member. */
  async getMemberDetail(userId: string, now: number): Promise<WorkspaceMemberDetail | null> {
    const [memberResult, identitiesResult, teamsResult, countsResult] =
      await this.db.batch<unknown>([
        this.db
          .prepare(
            `SELECT u.id AS user_id, u.display_name, u.email, u.email_verified, u.avatar_url,
                    u.suspended_at, u.created_at, u.updated_at,
                    r.id AS role_id, r.key AS role_key, r.name AS role_name
             FROM users u
             JOIN user_role_assignments ura ON ura.user_id = u.id
             JOIN roles r ON r.id = ura.role_id
             WHERE u.id = ?`
          )
          .bind(userId),
        this.db
          .prepare(
            `SELECT id, provider, provider_user_id, provider_login, provider_email, created_at
             FROM user_identities
             WHERE user_id = ?
             ORDER BY created_at ASC, id ASC`
          )
          .bind(userId),
        this.db
          .prepare(
            `SELECT m.team_id, t.name AS team_name, t.slug AS team_slug,
                    m.role, t.archived_at, m.created_at
             FROM team_memberships m
             JOIN teams t ON t.id = m.team_id
             WHERE m.user_id = ?
             ORDER BY CASE WHEN t.archived_at IS NULL THEN 0 ELSE 1 END ASC, LOWER(t.name) ASC, t.id ASC`
          )
          .bind(userId),
        this.db
          .prepare(
            `SELECT
               (SELECT COUNT(*) FROM sessions WHERE user_id = ?) AS sessions,
               (SELECT COUNT(*) FROM session_collaborators WHERE user_id = ?) AS shared_sessions,
               (SELECT COUNT(*) FROM automations WHERE user_id = ? AND deleted_at IS NULL) AS automations,
               (SELECT COUNT(*) FROM memories WHERE owner_user_id = ?) AS memories,
               (SELECT COUNT(*) FROM skill_profiles WHERE user_id = ?) AS skill_profiles,
               (SELECT COUNT(*) FROM user_scm_tokens WHERE user_id = ?) AS scm_tokens,
               (SELECT COUNT(*) FROM model_provider_account_authorizations WHERE user_id = ?) AS model_provider_connections,
               (SELECT COUNT(*) FROM auth_sessions WHERE userId = ? AND expiresAt > ?) AS active_browser_sessions,
               (SELECT COUNT(*) FROM personal_access_tokens WHERE user_id = ? AND expires_at > ?) AS personal_access_tokens`
          )
          .bind(userId, userId, userId, userId, userId, userId, userId, userId, now, userId, now),
      ]);
    const rawMember = memberResult.results[0];
    if (!rawMember) return null;
    const memberRow = parseMemberDetailRow(rawMember);
    const identities = identitiesResult.results.map((raw) => {
      const row = parseMemberIdentityDetailRow(raw);
      return {
        id: row.id,
        provider: row.provider,
        providerUserId: row.provider_user_id,
        login: row.provider_login,
        email: row.provider_email,
        createdAt: row.created_at,
      };
    });
    const connectedProviders = [...new Set(identities.map((identity) => identity.provider))].sort();
    const teams = teamsResult.results.map((raw) => {
      const row = parseMemberTeamMembershipRow(raw);
      return {
        teamId: row.team_id,
        teamName: row.team_name,
        teamSlug: row.team_slug,
        role: row.role,
        archivedAt: row.archived_at,
        createdAt: row.created_at,
      };
    });
    const countsRow = parseMemberRecordCountsRow(countsResult.results[0]);
    const parsed = workspaceMemberDetailSchema.safeParse({
      userId: memberRow.user_id,
      displayName: memberRow.display_name,
      email: memberRow.email,
      emailVerified: memberRow.email_verified === 1,
      avatarUrl: memberRow.avatar_url,
      suspendedAt: memberRow.suspended_at,
      createdAt: memberRow.created_at,
      updatedAt: memberRow.updated_at,
      role: toRoleReference(memberRow.role_id, memberRow.role_key, memberRow.role_name),
      connectedProviders,
      identities,
      teams,
      counts: {
        sessions: countsRow.sessions,
        sharedSessions: countsRow.shared_sessions,
        automations: countsRow.automations,
        memories: countsRow.memories,
        skillProfiles: countsRow.skill_profiles,
        scmTokens: countsRow.scm_tokens,
        modelProviderConnections: countsRow.model_provider_connections,
        activeBrowserSessions: countsRow.active_browser_sessions,
        personalAccessTokens: countsRow.personal_access_tokens,
      },
    });
    if (parsed.success) return parsed.data;
    throw new Error("Malformed persisted authorization member detail row");
  }

  /** Atomically revalidates the actor, preserves owner invariants, updates the role, and audits. */
  async replaceMemberRole(input: {
    targetUserId: string;
    roleId: string;
    actorUserId: string;
    requestId: string;
    now: number;
  }): Promise<AuthorizationMutationOutcome> {
    const transferGuard = rolePermissionPredicate("workspace.transfer_ownership");
    const targetIsOwner = userIsOwner(input.targetUserId);
    const otherOwnerExists = anotherUnsuspendedOwner(input.targetUserId);
    const stateChanged: SqlCondition = {
      sql: `EXISTS (
        SELECT 1 FROM user_role_assignments
        WHERE user_id = ? AND role_id <> ?
      )`,
      values: [input.targetUserId, input.roleId],
    };
    const mutation = this.mutationConditions(
      input.actorUserId,
      ["workspace.members.manage"],
      {
        sql: `EXISTS (SELECT 1 FROM roles WHERE id = ?)
            AND EXISTS (SELECT 1 FROM user_role_assignments WHERE user_id = ?)
            AND (NOT (${stateChanged.sql}) OR (
              ? = ?
              OR NOT (${targetIsOwner.sql})
              OR (${otherOwnerExists.sql})
            ))`,
        values: [
          input.roleId,
          input.targetUserId,
          ...stateChanged.values,
          input.roleId,
          OWNER_ROLE_ID,
          ...targetIsOwner.values,
          ...otherOwnerExists.values,
        ],
      },
      {
        actor: {
          sql: `NOT (${stateChanged.sql})
            OR (? <> ? AND NOT (${targetIsOwner.sql}))
            OR ${transferGuard.sql}`,
          values: [
            ...stateChanged.values,
            input.roleId,
            OWNER_ROLE_ID,
            ...targetIsOwner.values,
            ...transferGuard.values,
          ],
        },
        notFound: [
          {
            status: "role_not_found",
            condition: {
              sql: "NOT EXISTS (SELECT 1 FROM roles WHERE id = ?)",
              values: [input.roleId],
            },
          },
          {
            status: "member_not_found",
            condition: {
              sql: "NOT EXISTS (SELECT 1 FROM user_role_assignments WHERE user_id = ?)",
              values: [input.targetUserId],
            },
          },
        ],
      },
      stateChanged
    );
    const results = await this.db.batch([
      this.auditStatement(
        {
          requestId: input.requestId,
          actorUserId: input.actorUserId,
          action: "workspace.member_role_updated",
          resourceType: "user",
          resourceId: input.targetUserId,
          targetUserId: input.targetUserId,
          reasonCode: "member_role_updated",
          noOpReasonCode: "member_role_unchanged",
          occurredAt: input.now,
          metadata: (applied) => ({
            sql: `json_object(
              'before', json_object('roleId', (
                SELECT role_id FROM user_role_assignments WHERE user_id = ?
              )),
              'requested', json_object('roleId', ?),
              'after', json_object('roleId', CASE
                WHEN ${applied.sql} THEN ?
                ELSE (SELECT role_id FROM user_role_assignments WHERE user_id = ?)
              END)
            )`,
            values: [
              input.targetUserId,
              input.roleId,
              ...applied.values,
              input.roleId,
              input.targetUserId,
            ],
          }),
        },
        mutation.outcomeExpression,
        mutation.auditId
      ),
      this.db
        .prepare(`UPDATE users SET updated_at = ? WHERE id = ? AND ${mutation.writes.sql}`)
        .bind(input.now, input.targetUserId, ...mutation.writes.values),
      this.db
        .prepare(
          `UPDATE user_role_assignments SET role_id = ?
           WHERE user_id = ? AND ${mutation.writes.sql}`
        )
        .bind(input.roleId, input.targetUserId, ...mutation.writes.values),
    ]);
    return this.readMutationOutcome(results[0]);
  }

  /** Atomically revalidates the actor, preserves owner invariants, changes status, and audits. */
  async replaceMemberStatus(input: {
    targetUserId: string;
    suspended: boolean;
    actorUserId: string;
    requestId: string;
    now: number;
  }): Promise<AuthorizationMutationOutcome> {
    const transferGuard = rolePermissionPredicate("workspace.transfer_ownership");
    const targetIsOwner = userIsOwner(input.targetUserId);
    const otherOwnerExists = anotherUnsuspendedOwner(input.targetUserId);
    const stateChanged: SqlCondition = {
      sql: `EXISTS (
        SELECT 1 FROM users WHERE id = ?
          AND ((? = 1 AND suspended_at IS NULL) OR (? = 0 AND suspended_at IS NOT NULL))
      )`,
      values: [input.targetUserId, input.suspended ? 1 : 0, input.suspended ? 1 : 0],
    };
    const mutation = this.mutationConditions(
      input.actorUserId,
      ["workspace.members.manage"],
      {
        sql: `EXISTS (
            SELECT 1 FROM users
            JOIN user_role_assignments ON user_role_assignments.user_id = users.id
            WHERE users.id = ?
          )
          AND (NOT (${stateChanged.sql}) OR (
            ? = 0
            OR NOT (${targetIsOwner.sql})
            OR (${otherOwnerExists.sql})
          ))`,
        values: [
          input.targetUserId,
          ...stateChanged.values,
          input.suspended ? 1 : 0,
          ...targetIsOwner.values,
          ...otherOwnerExists.values,
        ],
      },
      {
        actor: {
          sql: `NOT (${stateChanged.sql}) OR NOT (${targetIsOwner.sql}) OR ${transferGuard.sql}`,
          values: [...stateChanged.values, ...targetIsOwner.values, ...transferGuard.values],
        },
        notFound: [
          {
            status: "member_not_found",
            condition: {
              sql: `NOT EXISTS (
                SELECT 1 FROM users
                JOIN user_role_assignments ON user_role_assignments.user_id = users.id
                WHERE users.id = ?
              )`,
              values: [input.targetUserId],
            },
          },
        ],
      },
      stateChanged
    );
    const statements: SqlStatement[] = [
      this.auditStatement(
        {
          requestId: input.requestId,
          actorUserId: input.actorUserId,
          action: "workspace.member_status_updated",
          resourceType: "user",
          resourceId: input.targetUserId,
          targetUserId: input.targetUserId,
          reasonCode: "member_status_updated",
          noOpReasonCode: "member_status_unchanged",
          occurredAt: input.now,
          metadata: (applied) => ({
            sql: `json_object(
              'before', json_object(
                'suspended', CASE
                  WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = ?) THEN NULL
                  WHEN (SELECT suspended_at FROM users WHERE id = ?) IS NULL
                  THEN json('false') ELSE json('true') END,
                'suspendedAt', (SELECT suspended_at FROM users WHERE id = ?)
              ),
              'requested', json_object('suspended', json(?)),
              'after', json_object(
                'suspended', CASE WHEN ${applied.sql} THEN json(?) ELSE CASE
                  WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = ?) THEN NULL
                  WHEN (SELECT suspended_at FROM users WHERE id = ?) IS NULL
                  THEN json('false') ELSE json('true') END END,
                'suspendedAt', CASE
                  WHEN ${applied.sql} THEN ?
                  ELSE (SELECT suspended_at FROM users WHERE id = ?)
                END
              )
            )`,
            values: [
              input.targetUserId,
              input.targetUserId,
              input.targetUserId,
              input.suspended ? "true" : "false",
              ...applied.values,
              input.suspended ? "true" : "false",
              input.targetUserId,
              input.targetUserId,
              ...applied.values,
              input.suspended ? input.now : null,
              input.targetUserId,
            ],
          }),
        },
        mutation.outcomeExpression,
        mutation.auditId
      ),
    ];
    if (input.suspended) {
      statements.push(
        this.db
          .prepare(`DELETE FROM auth_sessions WHERE userId = ? AND ${mutation.writes.sql}`)
          .bind(input.targetUserId, ...mutation.writes.values)
      );
    }
    statements.push(
      this.db
        .prepare(
          `UPDATE users SET suspended_at = ?, updated_at = ?
           WHERE id = ? AND ${mutation.writes.sql}`
        )
        .bind(
          input.suspended ? input.now : null,
          input.now,
          input.targetUserId,
          ...mutation.writes.values
        )
    );
    const results = await this.db.batch(statements);
    return this.readMutationOutcome(results[0]);
  }

  private mutationConditions(
    actorUserId: string,
    permissions: PermissionId[],
    resourceCondition: SqlCondition,
    options: {
      actor?: SqlCondition;
      notFound?: Array<{ status: NotFoundStatus; condition: SqlCondition }>;
    },
    stateChanged: SqlCondition
  ): {
    outcomeExpression: SqlCondition;
    writes: SqlCondition;
    auditId: string;
  } {
    const permissionGuards = permissions.map(rolePermissionPredicate);
    const actor: SqlCondition = {
      sql: `EXISTS (
           SELECT 1 FROM users u
           JOIN user_role_assignments ura ON ura.user_id = u.id
           JOIN roles r ON r.id = ura.role_id
           WHERE u.id = ? AND u.suspended_at IS NULL
               AND ${permissionGuards.map((guard) => guard.sql).join(" AND ")}
                ${options.actor ? `AND (${options.actor.sql})` : ""}
         )`,
      values: [
        actorUserId,
        ...permissionGuards.flatMap((guard) => guard.values),
        ...(options.actor?.values ?? []),
      ],
    };
    const auditId = crypto.randomUUID();
    const notFoundCases =
      options.notFound
        ?.map(({ status, condition }) => `WHEN (${condition.sql}) THEN '${status}'`)
        .join("\n             ") ?? "";
    const outcomeExpression: SqlCondition = {
      sql: `CASE
        WHEN NOT (${actor.sql}) THEN 'actor_authorization_changed'
        ${notFoundCases}
        WHEN NOT (${resourceCondition.sql}) THEN 'conflict'
        WHEN NOT (${stateChanged.sql}) THEN 'no_op'
        ELSE 'applied'
      END`,
      values: [
        ...actor.values,
        ...(options.notFound?.flatMap(({ condition }) => condition.values) ?? []),
        ...resourceCondition.values,
        ...stateChanged.values,
      ],
    };
    return {
      outcomeExpression,
      writes: {
        sql: `EXISTS (
          SELECT 1 FROM authorization_audit_events
          WHERE id = ? AND operation_result = 'applied'
        )`,
        values: [auditId],
      },
      auditId,
    };
  }

  private readMutationOutcome(result: { results: unknown[] }): AuthorizationMutationOutcome {
    const status = (result.results[0] as { status?: unknown } | undefined)?.status;
    if (
      status !== "applied" &&
      status !== "no_op" &&
      status !== "actor_authorization_changed" &&
      status !== "role_not_found" &&
      status !== "member_not_found" &&
      status !== "conflict"
    ) {
      throw new Error("Invalid authorization mutation outcome");
    }
    return { status };
  }

  private auditStatement(input: AuditInput, outcome: SqlCondition, auditId: string): SqlStatement {
    const metadata = input.metadata({ sql: "status = 'applied'", values: [] });
    return this.db
      .prepare(
        `WITH decision(status) AS (SELECT ${outcome.sql})
         INSERT INTO authorization_audit_events
          (id, occurred_at, request_id, principal_kind,
           actor_user_id_snapshot, action, resource_type, resource_id,
            target_user_id_snapshot, reason_code, operation_result, metadata_json)
          SELECT ?, ?, ?, 'user', ?, ?, ?, ?, ?,
            CASE status
              WHEN 'applied' THEN ?
              WHEN 'no_op' THEN ?
              WHEN 'actor_authorization_changed' THEN 'actor_authorization_changed'
              WHEN 'role_not_found' THEN 'role_not_found'
              WHEN 'member_not_found' THEN 'member_not_found'
              ELSE 'owner_conflict'
            END,
            CASE status
              WHEN 'applied' THEN 'applied'
              WHEN 'no_op' THEN 'no_op'
              WHEN 'actor_authorization_changed' THEN 'denied'
              ELSE 'rejected'
            END,
            ${metadata.sql}
           FROM decision
           RETURNING CASE reason_code
             WHEN ? THEN 'applied'
             WHEN ? THEN 'no_op'
             WHEN 'actor_authorization_changed' THEN 'actor_authorization_changed'
             WHEN 'role_not_found' THEN 'role_not_found'
             WHEN 'member_not_found' THEN 'member_not_found'
             ELSE 'conflict'
           END AS status`
      )
      .bind(
        ...outcome.values,
        auditId,
        input.occurredAt,
        input.requestId,
        input.actorUserId,
        input.action,
        input.resourceType,
        input.resourceId ?? null,
        input.targetUserId ?? null,
        input.reasonCode,
        input.noOpReasonCode,
        ...metadata.values,
        input.reasonCode,
        input.noOpReasonCode
      );
  }
}
