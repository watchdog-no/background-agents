import { describe, expect, it } from "vitest";
import type { SqlDatabase, SqlResult, SqlStatement } from "../db/sql-database";
import { AuthorizationService } from "./service";

const OWNER_ID = "11111111111111111111111111111111";
const ADMIN_ID = "22222222222222222222222222222222";
const MEMBER_ID = "33333333333333333333333333333333";

function result(rows: unknown[] = []): SqlResult {
  return { results: rows, meta: { changes: 0 } };
}

function fakeDatabase(options: {
  firstResults?: unknown[];
  batchResultsQueue?: SqlResult[][];
}): SqlDatabase {
  const firstResults = [...(options.firstResults ?? [])];
  const batchQueue = [...(options.batchResultsQueue ?? [])];
  return {
    prepare: () => {
      const statement: SqlStatement = {
        bind: () => statement,
        first: async <T>() => (firstResults.shift() as T | undefined) ?? null,
        run: async <T>() => result() as SqlResult<T>,
        all: async <T>() => result() as SqlResult<T>,
      };
      return statement;
    },
    batch: async <T>() => (batchQueue.shift() ?? []) as SqlResult<T>[],
  };
}

const ownerAuthRow = {
  user_id: OWNER_ID,
  suspended_at: null,
  role_id: "role_builtin_owner",
  role_key: "owner",
  role_name: "Owner",
};

const adminAuthRow = {
  user_id: ADMIN_ID,
  suspended_at: null,
  role_id: "role_builtin_administrator",
  role_key: "administrator",
  role_name: "Administrator",
};

const ownerDetailBatch: SqlResult[] = [
  result([
    {
      user_id: OWNER_ID,
      display_name: "Owner",
      email: "owner@example.com",
      email_verified: 1,
      avatar_url: null,
      suspended_at: null,
      created_at: 1000,
      updated_at: 2000,
      role_id: "role_builtin_owner",
      role_key: "owner",
      role_name: "Owner",
    },
  ]),
  result([
    {
      id: "ident-1",
      provider: "github",
      provider_user_id: "583231",
      provider_login: "owner-gh",
      provider_email: "owner@example.com",
      created_at: 1000,
    },
  ]),
  result([]),
  result([
    {
      sessions: 1,
      shared_sessions: 0,
      automations: 0,
      memories: 0,
      skill_profiles: 0,
      scm_tokens: 0,
      model_provider_connections: 0,
      active_browser_sessions: 1,
      personal_access_tokens: 0,
    },
  ]),
];

describe("AuthorizationService member reads", () => {
  it("withholds Owner connectedProviders from Administrators in listMembers", async () => {
    const db = fakeDatabase({
      firstResults: [adminAuthRow],
      batchResultsQueue: [
        [
          result([
            {
              user_id: OWNER_ID,
              display_name: "Owner",
              email: "owner@example.com",
              suspended_at: null,
              role_id: "role_builtin_owner",
              role_key: "owner",
              role_name: "Owner",
            },
            {
              user_id: MEMBER_ID,
              display_name: "Sam",
              email: "sam@example.com",
              suspended_at: null,
              role_id: "role_builtin_member",
              role_key: "member",
              role_name: "Member",
            },
          ]),
          result([
            { user_id: OWNER_ID, provider: "github" },
            { user_id: MEMBER_ID, provider: "github" },
            { user_id: MEMBER_ID, provider: "slack" },
          ]),
        ],
      ],
    });

    const members = await new AuthorizationService(db).listMembers(ADMIN_ID);

    expect(members).toEqual([
      expect.objectContaining({ userId: OWNER_ID, connectedProviders: null }),
      expect.objectContaining({ userId: MEMBER_ID, connectedProviders: ["github", "slack"] }),
    ]);
  });

  it("includes Owner connectedProviders for Owners in listMembers", async () => {
    const db = fakeDatabase({
      firstResults: [ownerAuthRow],
      batchResultsQueue: [
        [
          result([
            {
              user_id: OWNER_ID,
              display_name: "Owner",
              email: "owner@example.com",
              suspended_at: null,
              role_id: "role_builtin_owner",
              role_key: "owner",
              role_name: "Owner",
            },
          ]),
          result([{ user_id: OWNER_ID, provider: "github" }]),
        ],
      ],
    });

    const members = await new AuthorizationService(db).listMembers(OWNER_ID);

    expect(members).toEqual([
      expect.objectContaining({ userId: OWNER_ID, connectedProviders: ["github"] }),
    ]);
  });

  it("withholds Owner identities from Administrators in getMemberDetail", async () => {
    const db = fakeDatabase({
      firstResults: [adminAuthRow],
      batchResultsQueue: [ownerDetailBatch],
    });

    const detail = await new AuthorizationService(db).getMemberDetail(OWNER_ID, ADMIN_ID);

    expect(detail).toMatchObject({
      userId: OWNER_ID,
      connectedProviders: null,
      identities: null,
      counts: { sessions: 1, activeBrowserSessions: 1 },
    });
  });

  it("returns Owner identities to Owners in getMemberDetail", async () => {
    const db = fakeDatabase({
      firstResults: [ownerAuthRow],
      batchResultsQueue: [ownerDetailBatch],
    });

    const detail = await new AuthorizationService(db).getMemberDetail(OWNER_ID, OWNER_ID);

    expect(detail).toMatchObject({
      userId: OWNER_ID,
      connectedProviders: ["github"],
      identities: [{ provider: "github", login: "owner-gh", providerUserId: "583231" }],
    });
  });
});
