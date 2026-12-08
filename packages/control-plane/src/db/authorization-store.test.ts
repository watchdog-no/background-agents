import { describe, expect, it } from "vitest";
import { AuthorizationStore } from "./authorization-store";
import type { SqlDatabase, SqlResult, SqlStatement } from "./sql-database";

function result(changes: number, rows: unknown[] = []): SqlResult {
  return { results: rows, meta: { changes } };
}

function fakeDatabase(options: {
  batchResults?: SqlResult[];
  allResults?: unknown[];
  firstResults?: unknown[];
  prepared?: Array<{ sql: string; values: unknown[] }>;
}): SqlDatabase {
  const firstResults = [...(options.firstResults ?? [])];
  return {
    prepare: (sql) => {
      const prepared = { sql, values: [] as unknown[] };
      options.prepared?.push(prepared);
      const statement: SqlStatement = {
        bind: (...values) => {
          prepared.values = values;
          return statement;
        },
        first: async <T>() => (firstResults.shift() as T | undefined) ?? null,
        run: async <T>() => result(0) as SqlResult<T>,
        all: async <T>() => result(0, options.allResults) as SqlResult<T>,
      };
      return statement;
    },
    batch: async <T>() => {
      return (options.batchResults ?? []) as SqlResult<T>[];
    },
  };
}

const replaceMemberStatusInput: Parameters<AuthorizationStore["replaceMemberStatus"]>[0] = {
  targetUserId: "target",
  suspended: true,
  actorUserId: "actor",
  requestId: "request",
  now: 100,
};

describe("AuthorizationStore", () => {
  const canonicalUserId = "a".repeat(32);

  it("maps an effective authorization row with no role assignment", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        firstResults: [
          {
            user_id: "user-1",
            suspended_at: null,
            role_id: null,
            role_key: null,
            role_name: null,
          },
        ],
      })
    );

    await expect(store.getEffectiveAuthorization("user-1")).resolves.toEqual({
      userId: "user-1",
      suspendedAt: null,
      role: null,
    });
  });

  it("rejects a malformed effective authorization row", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        firstResults: [
          {
            user_id: "user-1",
            suspended_at: null,
            role_id: "role_builtin_owner",
            role_key: "superuser",
            role_name: "Owner",
          },
        ],
      })
    );

    await expect(store.getEffectiveAuthorization("user-1")).rejects.toThrow(
      "Malformed persisted authorization row"
    );
  });

  it("maps persistence role fields at the store boundary", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        allResults: [
          {
            id: "role_custom",
            key: null,
            name: "Custom",
            description: null,
            is_system: 0,
            assignment_count: "4",
          },
        ],
      })
    );

    await expect(store.listRoles()).resolves.toEqual([
      {
        id: "role_custom",
        key: null,
        name: "Custom",
        description: null,
        assignmentCount: 4,
      },
    ]);
  });

  it("rejects a malformed persisted role row", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        allResults: [
          {
            id: "role_custom",
            key: null,
            name: "Custom",
            description: null,
            assignment_count: "many",
          },
        ],
      })
    );

    await expect(store.listRoles()).rejects.toThrow("Malformed persisted authorization role row");
  });

  it.each([
    ["negative number", -1],
    ["fractional number", 1.5],
    ["negative string", "-1"],
    ["unsafe integer string", "9007199254740992"],
    ["overflowing digit string", "9".repeat(400)],
  ])("rejects a persisted role count that is a %s", async (_label, assignmentCount) => {
    const store = new AuthorizationStore(
      fakeDatabase({
        allResults: [
          {
            id: "role_custom",
            key: null,
            name: "Custom",
            description: null,
            assignment_count: assignmentCount,
          },
        ],
      })
    );

    await expect(store.listRoles()).rejects.toThrow("Malformed persisted authorization role row");
  });

  it("maps nullable persisted member fields and connected providers at the store boundary", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        batchResults: [
          result(0, [
            {
              user_id: canonicalUserId,
              display_name: null,
              email: null,
              suspended_at: null,
              role_id: "role_builtin_owner",
              role_key: "owner",
              role_name: "Owner",
            },
          ]),
          result(0, [
            { user_id: canonicalUserId, provider: "github" },
            { user_id: canonicalUserId, provider: "slack" },
          ]),
        ],
      })
    );

    await expect(store.listMembers()).resolves.toEqual([
      {
        userId: canonicalUserId,
        displayName: null,
        email: null,
        suspendedAt: null,
        role: {
          id: "role_builtin_owner",
          key: "owner",
          name: "Owner",
        },
        connectedProviders: ["github", "slack"],
      },
    ]);
  });

  it("maps full member details including identities, teams, and record counts", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        batchResults: [
          result(0, [
            {
              user_id: canonicalUserId,
              display_name: "Ada",
              email: "ada@example.com",
              email_verified: 1,
              avatar_url: "https://example.com/ada.png",
              suspended_at: null,
              created_at: 1000,
              updated_at: 2000,
              role_id: "role_builtin_member",
              role_key: "member",
              role_name: "Member",
            },
          ]),
          result(0, [
            {
              id: "ident-slack",
              provider: "slack",
              provider_user_id: "U0SLACK",
              provider_login: null,
              provider_email: "ada@corp.example",
              created_at: 1000,
            },
            {
              id: "ident-github",
              provider: "github",
              provider_user_id: "583231",
              provider_login: "ada-gh",
              provider_email: "ada@example.com",
              created_at: 1100,
            },
          ]),
          result(0, [
            {
              team_id: "team-1",
              team_name: "Platform",
              team_slug: "platform",
              role: "lead",
              archived_at: null,
              created_at: 1200,
            },
          ]),
          result(0, [
            {
              sessions: 5,
              shared_sessions: 2,
              automations: 1,
              memories: 3,
              skill_profiles: 1,
              scm_tokens: 1,
              model_provider_connections: 0,
              active_browser_sessions: 2,
              personal_access_tokens: 1,
            },
          ]),
        ],
      })
    );

    await expect(store.getMemberDetail(canonicalUserId, 5000)).resolves.toEqual({
      userId: canonicalUserId,
      displayName: "Ada",
      email: "ada@example.com",
      emailVerified: true,
      avatarUrl: "https://example.com/ada.png",
      suspendedAt: null,
      createdAt: 1000,
      updatedAt: 2000,
      role: { id: "role_builtin_member", key: "member", name: "Member" },
      connectedProviders: ["github", "slack"],
      identities: [
        {
          id: "ident-slack",
          provider: "slack",
          providerUserId: "U0SLACK",
          login: null,
          email: "ada@corp.example",
          createdAt: 1000,
        },
        {
          id: "ident-github",
          provider: "github",
          providerUserId: "583231",
          login: "ada-gh",
          email: "ada@example.com",
          createdAt: 1100,
        },
      ],
      teams: [
        {
          teamId: "team-1",
          teamName: "Platform",
          teamSlug: "platform",
          role: "lead",
          archivedAt: null,
          createdAt: 1200,
        },
      ],
      counts: {
        sessions: 5,
        sharedSessions: 2,
        automations: 1,
        memories: 3,
        skillProfiles: 1,
        scmTokens: 1,
        modelProviderConnections: 0,
        activeBrowserSessions: 2,
        personalAccessTokens: 1,
      },
    });
  });

  it("returns null from getMemberDetail when the user does not exist", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        batchResults: [result(0, []), result(0, []), result(0, []), result(0, [])],
      })
    );

    await expect(store.getMemberDetail(canonicalUserId, 5000)).resolves.toBeNull();
  });

  it.each([
    ["noncanonical user ID", { user_id: "user-1" }],
    ["negative suspension timestamp", { suspended_at: -1 }],
    ["fractional suspension timestamp", { suspended_at: 1.5 }],
  ])("rejects a persisted member row with a %s", async (_label, override) => {
    const store = new AuthorizationStore(
      fakeDatabase({
        batchResults: [
          result(0, [
            {
              user_id: canonicalUserId,
              display_name: null,
              email: null,
              suspended_at: null,
              role_id: "role_builtin_owner",
              role_key: "owner",
              role_name: "Owner",
              ...override,
            },
          ]),
          result(0, []),
        ],
      })
    );

    await expect(store.listMembers()).rejects.toThrow(
      "Malformed persisted authorization member row"
    );
  });

  it("rejects a partial persisted member row", async () => {
    const store = new AuthorizationStore(
      fakeDatabase({
        batchResults: [
          result(0, [
            {
              user_id: "user-1",
              display_name: null,
              email: null,
              suspended_at: null,
              role_id: "role_builtin_owner",
              role_key: "owner",
            },
          ]),
          result(0, []),
        ],
      })
    );

    await expect(store.listMembers()).rejects.toThrow(
      "Malformed persisted authorization member row"
    );
  });

  it("returns the mutation outcome from the audit insert that gates writes", async () => {
    const prepared: Array<{ sql: string; values: unknown[] }> = [];
    const store = new AuthorizationStore(
      fakeDatabase({
        prepared,
        batchResults: [result(1, [{ status: "applied" }]), result(1), result(1)],
      })
    );

    await expect(store.replaceMemberStatus(replaceMemberStatusInput)).resolves.toEqual({
      status: "applied",
    });

    expect(prepared[0].sql).toContain("INSERT INTO authorization_audit_events");
    expect(prepared[0].sql).toContain("RETURNING CASE reason_code");
    expect(prepared).toHaveLength(3);
    expect(prepared.some(({ sql }) => /^SELECT\s+CASE/.test(sql.trim()))).toBe(false);
    const auditId = prepared[0].values.find(
      (value) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value)
    );
    expect(auditId).toBeDefined();
    expect(prepared.slice(1).every(({ values }) => values.includes(auditId))).toBe(true);
  });
});
