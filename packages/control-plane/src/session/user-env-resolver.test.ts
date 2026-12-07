/**
 * Unit tests for UserEnvResolver.
 *
 * The resolver is exercised against a real SessionCoreRepository over a fake
 * DO SqlStorage and real secret stores over a fake SqlDatabase (real AES-GCM
 * round-trips via encryptToken), so these tests pin the observable throw and
 * return surface rather than the fakes.
 */
import { TEST_MODELS } from "@open-inspect/shared/models";
import { beforeEach, describe, it, expect, vi } from "vitest";
import type { ModelProviderId } from "@open-inspect/shared/model-providers";
import type { Env } from "../types";

const storedProviderKeys = vi.hoisted(
  () => new Map<string, { fields: Record<string, string | Record<string, string>> }>()
);
const unreadableProviderKeys = vi.hoisted(() => new Set<string>());
vi.mock("../db/provider-api-keys", () => ({
  listConfiguredApiKeyProviders: async () => [...storedProviderKeys.keys()],
  readProviderApiKey: async (_db: unknown, _env: unknown, provider: string) => {
    if (unreadableProviderKeys.has(provider)) throw new Error("decryption failed");
    return storedProviderKeys.get(provider) ?? null;
  },
}));
const storedAccountCredentials = vi.hoisted(
  () => new Map<string, { payload: unknown; credentialSchemaVersion: number }>()
);
vi.mock("../db/provider-account-credentials", () => ({
  ProviderCredentialStore: class {
    async readCredentialState(accountId: string) {
      return storedAccountCredentials.get(accountId) ?? null;
    }
  },
}));
import { UserEnvResolver } from "./user-env-resolver";
import { resolveSessionRepoId } from "./repo-id-resolution";
import {
  MAX_COMBINED_SECRETS_BYTES,
  MAX_TOTAL_VALUE_SIZE,
  MAX_VALUE_SIZE,
  SecretsCapExceededError,
} from "../db/secrets-validation";
import { SessionCoreRepository } from "./session-core-repository";
import { encryptToken, generateEncryptionKey } from "../auth/crypto";
import type { Logger } from "../logger";
import type { SqlDatabase, SqlResult, SqlStatement } from "../db/sql-database";
import type { SqlResult as StorageSqlResult, SqlStorage } from "./sql-storage";
import type { SessionProviderAuthMode } from "@open-inspect/shared/types/provider-accounts";
import type { SessionRepositoryRow, SessionRow } from "./types";

const ENCRYPTION_KEY = generateEncryptionKey();

function storeProviderKey(provider: ModelProviderId, envVar: string, value: string) {
  storedProviderKeys.set(provider, { fields: { [envVar]: value } });
}

beforeEach(() => {
  storedProviderKeys.clear();
  storedAccountCredentials.clear();
});

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface LogEntry {
  level: "debug" | "info" | "warn" | "error";
  msg: string;
  data?: Record<string, unknown>;
}

function recordingLogger(entries: LogEntry[]): Logger {
  const push = (level: LogEntry["level"]) => (msg: string, data?: Record<string, unknown>) => {
    entries.push({ level, msg, data });
  };
  return {
    debug: push("debug"),
    info: push("info"),
    warn: push("warn"),
    error: push("error"),
    child: () => recordingLogger(entries),
  };
}

function notUsedHere(member: string): never {
  throw new Error(`${member} is not exercised by the user-env-resolver suite`);
}

/** DO-embedded SQLite fake backing a real SessionCoreRepository. */
function fakeSqlStorage(state: { session: SessionRow | null; memberRows: SessionRepositoryRow[] }) {
  const calls: Array<{ query: string; params: unknown[] }> = [];
  const sql: SqlStorage = {
    exec(query: string, ...params: unknown[]): StorageSqlResult {
      calls.push({ query, params });
      let rows: unknown[] = [];
      if (query === "SELECT * FROM session LIMIT 1") {
        rows = state.session ? [state.session] : [];
      } else if (query === "SELECT * FROM session_repositories ORDER BY position") {
        rows = state.memberRows;
      } else if (!query.startsWith("UPDATE session SET repo_id")) {
        throw new Error(`Unexpected DO storage query: ${query}`);
      }
      return { toArray: () => rows, one: () => rows[0] ?? null, rowsWritten: 1 };
    },
  };
  return { sql, calls };
}

type D1Row = Record<string, unknown>;

class FakeStatement implements SqlStatement {
  private bound: unknown[] = [];

  constructor(
    private readonly db: FakeSqlDatabase,
    private readonly query: string
  ) {}

  bind(...values: unknown[]): SqlStatement {
    this.bound = values;
    return this;
  }

  first<T = Record<string, unknown>>(): Promise<T | null> {
    if (this.query === "SELECT * FROM sessions WHERE id = ?") {
      this.db.sessionIndexBinds.push(this.bound[0]);
      return Promise.resolve(this.db.sessionIndexRow as T | null);
    }
    if (this.query.includes("FROM model_provider_accounts")) {
      return Promise.resolve((this.db.accountRow as T | null) ?? null);
    }
    return Promise.reject(new Error(`first() is not used by the resolver: ${this.query}`));
  }

  run<T = Record<string, unknown>>(): Promise<SqlResult<T>> {
    return Promise.reject(new Error(`run() is not used by the resolver: ${this.query}`));
  }

  async all<T = Record<string, unknown>>(): Promise<SqlResult<T>> {
    const rows: unknown[] = this.db.rowsFor(this.query, this.bound);
    return { results: rows as T[], meta: { changes: 0 } };
  }
}

/** Read-only D1 fake covering exactly the queries the resolver's stores run. */
class FakeSqlDatabase implements SqlDatabase {
  readonly queries: string[] = [];
  readonly providerAuthBinds: unknown[] = [];
  providerAuthRows: D1Row[] = [];
  /** The bound provider account the pre-spawn check reads; null means removed. */
  accountRow: D1Row | null = null;
  sessionIndexRow: D1Row | null = null;
  readonly sessionIndexBinds: unknown[] = [];
  globalSecretRows: D1Row[] = [];
  readonly repoSecretRowsByRepoId = new Map<number, D1Row[]>();
  readonly environmentSecretRowsById = new Map<string, D1Row[]>();
  readonly teamSecretRowsById = new Map<string, D1Row[]>();

  prepare(query: string): SqlStatement {
    return new FakeStatement(this, query.replace(/\s+/g, " ").trim());
  }

  batch<T = unknown>(): Promise<SqlResult<T>[]> {
    return Promise.reject(new Error("batch() is not used by the resolver"));
  }

  rowsFor(query: string, bound: unknown[]): D1Row[] {
    this.queries.push(query);
    if (query.startsWith("SELECT provider, auth_mode")) {
      this.providerAuthBinds.push(bound[0]);
      return this.providerAuthRows;
    }
    if (query === "SELECT key, encrypted_value FROM global_secrets") {
      return this.globalSecretRows;
    }
    if (query === "SELECT key, encrypted_value FROM team_secrets WHERE team_id = ?") {
      return this.teamSecretRowsById.get(bound[0] as string) ?? [];
    }
    if (query === "SELECT key, encrypted_value FROM repo_secrets WHERE repo_id = ?") {
      return this.repoSecretRowsByRepoId.get(bound[0] as number) ?? [];
    }
    if (query === "SELECT key, encrypted_value FROM environment_secrets WHERE environment_id = ?") {
      return this.environmentSecretRowsById.get(bound[0] as string) ?? [];
    }
    throw new Error(`Unexpected D1 query: ${query}`);
  }
}

async function secretRows(secrets: Record<string, string>): Promise<D1Row[]> {
  const rows: D1Row[] = [];
  for (const [key, value] of Object.entries(secrets)) {
    rows.push({ key, encrypted_value: await encryptToken(value, ENCRYPTION_KEY) });
  }
  return rows;
}

function providerAuthRows(modes: {
  openai: SessionProviderAuthMode;
  xai: SessionProviderAuthMode;
  anthropic?: SessionProviderAuthMode;
  "google-vertex"?: SessionProviderAuthMode;
  "amazon-bedrock"?: SessionProviderAuthMode;
}): D1Row[] {
  return (["openai", "xai", "anthropic", "google-vertex", "amazon-bedrock"] as const).map(
    (provider) => ({
      provider,
      auth_mode: modes[provider] ?? "api_key",
      provider_account_id: modes[provider] === "provider_account" ? "1".repeat(32) : null,
      selection_source: "explicit",
      inherited_from_session_id: null,
    })
  );
}

const API_KEY_MODES = { openai: "api_key", xai: "api_key", anthropic: "api_key" } as const;

function accountRow(status: string, overrides: Partial<D1Row> = {}): D1Row {
  return {
    id: "1".repeat(32),
    provider: "anthropic",
    display_name: "Owner Claude",
    external_account_id: null,
    status,
    created_by: null,
    updated_by: null,
    last_verified_at: null,
    last_used_at: null,
    created_at: 1,
    updated_at: 1,
    archived_at: null,
    lifecycle_version: 0,
    ...overrides,
  };
}

function sessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: "sess-1",
    session_name: "sess-public-1",
    title: null,
    repo_owner: "acme",
    repo_name: "web",
    repo_id: 90101,
    base_branch: "main",
    branch_name: null,
    base_sha: null,
    current_sha: null,
    agent_session_id: null,
    harness: "opencode",
    model: TEST_MODELS.default,
    reasoning_effort: null,
    status: "active",
    status_revision: 1,
    parent_session_id: null,
    spawn_source: "user",
    spawn_depth: 0,
    code_server_enabled: 0,
    vnc_enabled: 0,
    total_cost: 0,
    max_cost_usd: null,
    budget_exhausted: 0,
    sandbox_settings: null,
    environment_id: null,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function memberRow(
  position: number,
  repoOwner: string,
  repoName: string,
  repoId: number | null
): SessionRepositoryRow {
  return {
    position,
    repo_owner: repoOwner,
    repo_name: repoName,
    repo_id: repoId,
    base_branch: "main",
    branch_name: null,
    base_sha: null,
    current_sha: null,
  };
}

function makeHarness(
  options: {
    session?: SessionRow | null;
    memberRows?: SessionRepositoryRow[];
    /** Defaults to ENCRYPTION_KEY — the key is required in production. */
    encryptionKey?: string;
    /** Omit to model an unset SECRETS_CAP_ENFORCEMENT (fail-closed enforce). */
    capEnforcement?: string;
    resolveRepoId?: (session: SessionRow) => Promise<number>;
  } = {}
) {
  const session = options.session === undefined ? sessionRow() : options.session;
  const storage = fakeSqlStorage({ session, memberRows: options.memberRows ?? [] });
  const db = new FakeSqlDatabase();
  db.sessionIndexRow = session
    ? {
        ...session,
        id: session.session_name ?? session.id,
        root_session_id: session.session_name ?? session.id,
        automation_id: null,
        automation_run_id: null,
        scm_login: null,
        user_id: null,
        owner_team_id: null,
        visibility: "workspace",
        project_id: null,
        active_duration_ms: 0,
        message_count: 0,
        pr_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        reasoning_tokens: 0,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      }
    : null;
  const logs: LogEntry[] = [];
  const log = recordingLogger(logs);
  const sessionCoreRepository = new SessionCoreRepository(storage.sql, (closure) => closure());
  let resolveRepoIdCalls = 0;
  // Default mirrors production wiring: the real resolution function over a
  // provider thunk that throws, so short-circuits work and any path that
  // would construct the SCM provider fails the test loudly.
  const resolveRepoId =
    options.resolveRepoId ??
    ((sessionForRepoId: SessionRow) =>
      resolveSessionRepoId(sessionForRepoId, sessionCoreRepository, () =>
        notUsedHere("sourceControlProvider")
      ));

  const resolver = new UserEnvResolver({
    db,
    sessionCoreRepository,
    resolveRepoId: (sessionForRepoId) => {
      resolveRepoIdCalls += 1;
      return resolveRepoId(sessionForRepoId);
    },
    durableObjectId: "do-id-fallback",
    repoSecretsEncryptionKey: options.encryptionKey ?? ENCRYPTION_KEY,
    env: {} as Env,
    secretsCapEnforcement: options.capEnforcement,
    log,
  });

  return {
    resolver,
    db,
    logs,
    sqlCalls: storage.calls,
    resolveRepoIdCalls: () => resolveRepoIdCalls,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("UserEnvResolver", () => {
  describe("missing session row", () => {
    it("returns undefined from getUserEnvVars after a warn, without touching D1", async () => {
      const h = makeHarness({ session: null });

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();

      expect(h.logs).toContainEqual({
        level: "warn",
        msg: "Cannot load secrets: no session",
        data: undefined,
      });
      expect(h.db.queries).toEqual([]);
    });

    it("returns null from getProviderAuthenticationError", async () => {
      const h = makeHarness({ session: null });

      await expect(h.resolver.getProviderAuthenticationError("openai/gpt-5")).resolves.toBeNull();
    });
  });

  describe("with no stored secrets", () => {
    it("returns undefined (not {}) when no provider is managed", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
    });
  });

  describe("harness-scoped sandbox env", () => {
    it("drops OpenAI endpoint overrides for a Codex session but keeps the API key", async () => {
      const h = makeHarness({ session: sessionRow({ harness: "codex" }) });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      storeProviderKey("openai", "OPENAI_API_KEY", "sk-user");
      h.db.globalSecretRows = await secretRows({
        OPENAI_BASE_URL: "https://proxy.example",
        KEEP: "1",
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        OPENAI_API_KEY: "sk-user",
        KEEP: "1",
      });
    });
  });

  describe("provider credentials", () => {
    it("injects stored API keys and ignores scoped secrets with provider env names", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      storeProviderKey("anthropic", "ANTHROPIC_API_KEY", "stored");
      storeProviderKey("deepseek", "DEEPSEEK_API_KEY", "ds-stored");
      h.db.globalSecretRows = await secretRows({
        ANTHROPIC_API_KEY: "legacy-global",
        DEEPSEEK_API_KEY: "legacy-global",
        KEEP: "1",
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        ANTHROPIC_API_KEY: "stored",
        DEEPSEEK_API_KEY: "ds-stored",
        KEEP: "1",
      });
      expect(await h.resolver.getProviderAuthenticationError("anthropic/model")).toBeNull();
    });

    it("skips a stored key that cannot be decrypted and still injects the others", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      storeProviderKey("anthropic", "ANTHROPIC_API_KEY", "stored");
      storeProviderKey("deepseek", "DEEPSEEK_API_KEY", "ds-stored");
      unreadableProviderKeys.add("deepseek");
      try {
        await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
          ANTHROPIC_API_KEY: "stored",
        });
      } finally {
        unreadableProviderKeys.clear();
      }
    });

    it("strips scoped provider secrets when nothing is stored and reports the auth error", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.globalSecretRows = await secretRows({ ANTHROPIC_API_KEY: "legacy-global" });

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
      expect(await h.resolver.getProviderAuthenticationError("anthropic/model")).toContain(
        "Model Providers"
      );
    });

    it("does not inject a stored key for a provider bound to a connected account", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows({ ...API_KEY_MODES, openai: "provider_account" });
      storeProviderKey("openai", "OPENAI_API_KEY", "stored");

      const env = await h.resolver.getUserEnvVars();
      expect(env).toEqual({ OPENAI_OAUTH_MANAGED: "1" });
    });
  });

  describe("session-target secret fold", () => {
    it("loads team secrets from current D1 ownership without advertising team-only OAuth", async () => {
      const h = makeHarness();
      h.db.sessionIndexRow!.owner_team_id = "team_a";
      h.db.providerAuthRows = providerAuthRows({ ...API_KEY_MODES, xai: "legacy_scoped_oauth" });
      h.db.globalSecretRows = await secretRows({ SHARED: "global" });
      h.db.teamSecretRowsById.set(
        "team_a",
        await secretRows({
          SHARED: "team",
          XAI_OAUTH_REFRESH_TOKEN: "team-refresh",
        })
      );
      expect(await h.resolver.getUserEnvVars()).toEqual({ SHARED: "team" });
      expect(h.db.sessionIndexBinds).toEqual(["sess-public-1"]);
    });

    it.each([
      ["openai", null],
      ["openai", "env-1"],
      ["xai", null],
      ["xai", "env-1"],
    ] as const)(
      "retains the %s API key when only team OAuth is configured for %s",
      async (provider, environmentId) => {
        const h = makeHarness({ session: sessionRow({ environment_id: environmentId }) });
        h.db.sessionIndexRow!.owner_team_id = "team_a";
        h.db.providerAuthRows = providerAuthRows({
          ...API_KEY_MODES,
          [provider]: "legacy_scoped_oauth",
        });
        const prefix = provider.toUpperCase();
        storeProviderKey(provider, `${prefix}_API_KEY`, "team-api-key");
        h.db.teamSecretRowsById.set(
          "team_a",
          await secretRows({
            [`${prefix}_OAUTH_REFRESH_TOKEN`]: "unreadable-team-token",
          })
        );
        expect(await h.resolver.getUserEnvVars()).toEqual({
          [`${prefix}_API_KEY`]: "team-api-key",
        });
        expect(await h.resolver.getProviderAuthenticationError(`${provider}/model`)).toBeNull();
        storedProviderKeys.clear();
        expect(await h.resolver.getProviderAuthenticationError(`${provider}/model`)).toContain(
          "authentication"
        );
      }
    );

    it.each([null, "env-1"])(
      "still advertises readable global OAuth for target %s",
      async (environmentId) => {
        const h = makeHarness({ session: sessionRow({ environment_id: environmentId }) });
        h.db.sessionIndexRow!.owner_team_id = "team_a";
        h.db.providerAuthRows = providerAuthRows({ ...API_KEY_MODES, xai: "legacy_scoped_oauth" });
        h.db.globalSecretRows = await secretRows({
          XAI_OAUTH_REFRESH_TOKEN: "readable-global-token",
        });
        storeProviderKey("xai", "XAI_API_KEY", "stored-key");
        h.db.teamSecretRowsById.set(
          "team_a",
          await secretRows({ XAI_OAUTH_REFRESH_TOKEN: "unreadable-team-token" })
        );
        expect(await h.resolver.getUserEnvVars()).toEqual({ XAI_OAUTH_MANAGED: "1" });
      }
    );

    it("does not query team secrets for workspace ownership", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.teamSecretRowsById.set("team_a", await secretRows({ TEAM_ONLY: "private" }));
      expect(await h.resolver.getUserEnvVars()).toBeUndefined();
      expect(h.db.queries.some((query) => query.includes("team_secrets"))).toBe(false);
    });

    it("fails closed when the authoritative session index row is missing", async () => {
      const h = makeHarness();
      h.db.sessionIndexRow = null;
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      await expect(h.resolver.getUserEnvVars()).rejects.toThrow("Session index row not found");
    });

    async function foldHarness(
      secondarySecrets: Record<string, string>,
      primarySecrets: Record<string, string>
    ) {
      const h = makeHarness({
        memberRows: [memberRow(0, "acme", "web", 90101), memberRow(1, "acme", "backend", 90102)],
        encryptionKey: ENCRYPTION_KEY,
      });
      h.db.providerAuthRows = providerAuthRows({
        openai: "api_key",
        xai: "legacy_scoped_oauth",
        anthropic: "api_key",
      });
      h.db.globalSecretRows = await secretRows({ SHARED: "global", ONLY_GLOBAL: "g" });
      h.db.repoSecretRowsByRepoId.set(90101, await secretRows(primarySecrets));
      h.db.repoSecretRowsByRepoId.set(90102, await secretRows(secondarySecrets));
      return h;
    }

    it("folds members with the primary winning, and excludes secondary repos from the managed broker env", async () => {
      const h = await foldHarness(
        { SHARED: "backend", ONLY_BACKEND: "b", XAI_OAUTH_REFRESH_TOKEN: "legacy-xai" },
        { SHARED: "web", ONLY_WEB: "w" }
      );

      // The secondary's legacy OAuth token is stripped from the exposed env and,
      // because only global + primary feed broker secrets, does NOT mark xai managed.
      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        SHARED: "web",
        ONLY_GLOBAL: "g",
        ONLY_WEB: "w",
        ONLY_BACKEND: "b",
      });
    });

    it("marks a provider managed when the legacy token comes from the primary repo", async () => {
      const h = await foldHarness(
        { SHARED: "backend", ONLY_BACKEND: "b" },
        { SHARED: "web", ONLY_WEB: "w", XAI_OAUTH_REFRESH_TOKEN: "legacy-xai" }
      );

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        SHARED: "web",
        ONLY_GLOBAL: "g",
        ONLY_WEB: "w",
        ONLY_BACKEND: "b",
        XAI_OAUTH_MANAGED: "1",
      });
    });

    it("returns undefined (not {}) when every source is empty", async () => {
      const h = makeHarness({ encryptionKey: ENCRYPTION_KEY });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
    });

    it("sources environment secrets without the member filter and never reads repo secrets", async () => {
      const h = makeHarness({
        session: sessionRow({ environment_id: "env-1" }),
        encryptionKey: ENCRYPTION_KEY,
      });
      h.db.providerAuthRows = providerAuthRows({
        openai: "api_key",
        xai: "legacy_scoped_oauth",
        anthropic: "api_key",
      });
      h.db.globalSecretRows = await secretRows({ SHARED: "global", ONLY_GLOBAL: "g" });
      h.db.environmentSecretRowsById.set(
        "env-1",
        await secretRows({ SHARED: "env", FROM_ENV: "e", XAI_OAUTH_REFRESH_TOKEN: "legacy-xai" })
      );

      // Environment sources also feed the broker env, so the legacy token marks xai managed.
      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        SHARED: "env",
        ONLY_GLOBAL: "g",
        FROM_ENV: "e",
        XAI_OAUTH_MANAGED: "1",
      });
      expect(h.db.queries.some((query) => query.includes("repo_secrets"))).toBe(false);
    });

    it("skips a secondary member with no resolvable repo id without touching the provider", async () => {
      const h = makeHarness({
        memberRows: [memberRow(0, "acme", "web", 90101), memberRow(1, "acme", "backend", null)],
        encryptionKey: ENCRYPTION_KEY,
      });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.globalSecretRows = await secretRows({ ONLY_GLOBAL: "g" });
      h.db.repoSecretRowsByRepoId.set(90101, await secretRows({ ONLY_WEB: "w" }));

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        ONLY_GLOBAL: "g",
        ONLY_WEB: "w",
      });

      // The id-less secondary contributes nothing: exactly one repo_secrets read
      // (the primary's) and no lazy repo-id resolution.
      expect(h.db.queries.filter((query) => query.includes("repo_secrets"))).toHaveLength(1);
      expect(h.resolveRepoIdCalls()).toBe(0);
    });

    it("resolves the repo id lazily for a legacy primary member row", async () => {
      const h = makeHarness({
        memberRows: [memberRow(0, "acme", "web", null)],
        encryptionKey: ENCRYPTION_KEY,
        resolveRepoId: async () => 90101,
      });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.repoSecretRowsByRepoId.set(90101, await secretRows({ ONLY_WEB: "w" }));

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({ ONLY_WEB: "w" });

      // The primary's null row id routes through the injected capability, and
      // the id it returns keys the repo-secrets read.
      expect(h.resolveRepoIdCalls()).toBe(1);
    });

    it("resolves repo secrets without constructing the source control provider", async () => {
      const h = makeHarness({ encryptionKey: ENCRYPTION_KEY });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.globalSecretRows = await secretRows({ FOO: "bar" });
      h.db.repoSecretRowsByRepoId.set(90101, await secretRows({ BAZ: "qux" }));

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({ FOO: "bar", BAZ: "qux" });

      // The synthesized primary (no member rows) routes through the capability
      // once, which short-circuits on the session's repo_id; the harness
      // default throws if the provider thunk is ever invoked.
      expect(h.resolveRepoIdCalls()).toBe(1);
    });
  });

  describe("secrets cap", () => {
    // Every scope must be reachable through the production write path: each
    // value within MAX_VALUE_SIZE and each scope within MAX_TOTAL_VALUE_SIZE.
    // Three individually valid scopes together exceed the combined cap.
    const CAP_VALUE = "x".repeat(MAX_VALUE_SIZE / 2);
    const PER_SCOPE_COUNT = 6;
    const SCOPE_COUNT = 3;
    const TOTAL_KEYS = PER_SCOPE_COUNT * SCOPE_COUNT;

    function bulkScope(prefix: string): Record<string, string> {
      return Object.fromEntries(
        Array.from({ length: PER_SCOPE_COUNT }, (_, i) => [`${prefix}_${i}`, CAP_VALUE])
      );
    }

    async function overCapHarness(capEnforcement?: string) {
      expect(PER_SCOPE_COUNT * CAP_VALUE.length).toBeLessThanOrEqual(MAX_TOTAL_VALUE_SIZE);
      expect(TOTAL_KEYS * CAP_VALUE.length).toBeGreaterThan(MAX_COMBINED_SECRETS_BYTES);

      const h = makeHarness({
        memberRows: [memberRow(0, "acme", "web", 90101), memberRow(1, "acme", "backend", 90102)],
        encryptionKey: ENCRYPTION_KEY,
        capEnforcement,
      });
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);
      h.db.globalSecretRows = await secretRows(bulkScope("BULK_G"));
      h.db.repoSecretRowsByRepoId.set(90101, await secretRows(bulkScope("BULK_A")));
      h.db.repoSecretRowsByRepoId.set(90102, await secretRows(bulkScope("BULK_B")));
      return h;
    }

    it("rejects an over-cap payload when enforcement is unset (fail closed)", async () => {
      const h = await overCapHarness();

      await expect(h.resolver.getUserEnvVars()).rejects.toThrow(SecretsCapExceededError);

      expect(h.logs).toContainEqual(
        expect.objectContaining({ level: "error", msg: "secrets.cap_exceeded" })
      );
    });

    it("resolves the oversized payload in warn mode and logs the breach", async () => {
      const h = await overCapHarness("warn");

      const env = await h.resolver.getUserEnvVars();

      expect(Object.keys(env ?? {})).toHaveLength(TOTAL_KEYS);
      expect(h.logs).toContainEqual(
        expect.objectContaining({ level: "warn", msg: "secrets.cap_exceeded" })
      );
    });
  });

  describe("getProviderAuthenticationError", () => {
    it("returns the provider message and logs when authentication is unavailable", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);

      await expect(
        h.resolver.getProviderAuthenticationError("openai/gpt-5-codex")
      ).resolves.toMatch(/No OpenAI authentication is configured/);

      expect(h.logs).toContainEqual({
        level: "error",
        msg: "provider_auth.unavailable",
        data: { event: "provider_auth.unavailable", provider: "openai", auth_mode: "api_key" },
      });
    });

    it("returns null when the provider is authenticated", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows({
        openai: "provider_account",
        xai: "api_key",
        anthropic: "api_key",
      });
      h.db.accountRow = accountRow("active");

      await expect(h.resolver.getProviderAuthenticationError("openai/gpt-5")).resolves.toBeNull();
    });

    it.each([
      ["disabled", accountRow("disabled"), "disabled"],
      ["fenced", accountRow("reconnect_required"), "needs to be reconnected"],
      ["archived", accountRow("active", { archived_at: 5 }), "was removed"],
      ["missing", null, "was removed"],
    ] as const)(
      "fails the prompt before spawn when the bound account is %s",
      async (_label, row, fragment) => {
        const h = makeHarness();
        h.db.providerAuthRows = providerAuthRows({
          openai: "api_key",
          xai: "api_key",
          anthropic: "provider_account",
        });
        h.db.accountRow = row;

        await expect(
          h.resolver.getProviderAuthenticationError("anthropic/claude-sonnet-4-6")
        ).resolves.toContain(fragment);
      }
    );

    it("returns null for providers without a subscription method", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);

      await expect(
        h.resolver.getProviderAuthenticationError("deepseek/deepseek-chat")
      ).resolves.toBeNull();
    });

    it("requires a stored key for an api_key Anthropic session", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES);

      await expect(
        h.resolver.getProviderAuthenticationError("anthropic/claude-sonnet-4-5")
      ).resolves.toContain("Model Providers");
      storeProviderKey("anthropic", "ANTHROPIC_API_KEY", "stored");
      await expect(
        h.resolver.getProviderAuthenticationError("anthropic/claude-sonnet-4-5")
      ).resolves.toBeNull();
    });
  });

  describe("google-vertex credentials", () => {
    const VERTEX_ACCOUNT_ID = "1".repeat(32);
    const VERTEX_MODEL = "google-vertex/gemini-4-hydrogen";

    function vertexModes(mode: SessionProviderAuthMode) {
      return { ...API_KEY_MODES, "google-vertex": mode } as const;
    }

    function storeServiceAccount(fields: Record<string, string | Record<string, string>> = {}) {
      storedProviderKeys.set("google-vertex", {
        fields: {
          serviceAccountJson: '{"type":"service_account"}',
          project: "demo-project",
          location: "us-east5",
          ...fields,
        },
      });
    }

    function storeKeylessAccount(fields: Record<string, unknown>) {
      storedAccountCredentials.set(VERTEX_ACCOUNT_ID, {
        payload: { kind: "application_default_credentials", fields },
        credentialSchemaVersion: 1,
      });
    }

    it("injects the service account JSON, project, location and JSON-encoded labels", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("api_key"));
      storeServiceAccount({ labels: { team: "platform", env: "prod" } });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        GOOGLE_VERTEX_CREDENTIALS_JSON: '{"type":"service_account"}',
        GOOGLE_VERTEX_PROJECT: "demo-project",
        GOOGLE_VERTEX_LOCATION: "us-east5",
        GOOGLE_VERTEX_LABELS_JSON: '{"team":"platform","env":"prod"}',
      });
      expect(await h.resolver.getProviderAuthenticationError(VERTEX_MODEL)).toBeNull();
    });

    it("resolves the default service account when the snapshot has no google-vertex row", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES).filter(
        (row) => row.provider !== "google-vertex"
      );
      storeServiceAccount();

      await expect(h.resolver.getUserEnvVars()).resolves.toMatchObject({
        GOOGLE_VERTEX_CREDENTIALS_JSON: '{"type":"service_account"}',
        GOOGLE_VERTEX_PROJECT: "demo-project",
      });
    });

    it("always sets an explicit location, defaulting to global, and omits empty labels", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("api_key"));
      storedProviderKeys.set("google-vertex", {
        fields: { serviceAccountJson: "{}", project: "demo-project", labels: {} },
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        GOOGLE_VERTEX_CREDENTIALS_JSON: "{}",
        GOOGLE_VERTEX_PROJECT: "demo-project",
        GOOGLE_VERTEX_LOCATION: "global",
      });
    });

    it("never lets scoped secrets define or shadow the Vertex names", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("api_key"));
      h.db.globalSecretRows = await secretRows({
        GOOGLE_VERTEX_CREDENTIALS_JSON: "scoped",
        GOOGLE_VERTEX_PROJECT: "scoped",
        GOOGLE_VERTEX_LOCATION: "scoped",
        GOOGLE_VERTEX_LABELS_JSON: "scoped",
        GOOGLE_VERTEX_ADC_MANAGED: "1",
        KEEP: "1",
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({ KEEP: "1" });
      storeServiceAccount();
      const env = await h.resolver.getUserEnvVars();
      expect(env?.GOOGLE_VERTEX_PROJECT).toBe("demo-project");
      expect(env?.GOOGLE_VERTEX_ADC_MANAGED).toBeUndefined();
    });

    it("reports an auth error for a Vertex model without a service account", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("api_key"));
      expect(await h.resolver.getProviderAuthenticationError(VERTEX_MODEL)).toContain(
        "Google Vertex AI"
      );
    });

    it("keyless: injects only project, location and labels, plus the managed marker", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "google-vertex" });
      storeKeylessAccount({ project: "adc-project", labels: { team: "platform" } });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        GOOGLE_VERTEX_PROJECT: "adc-project",
        GOOGLE_VERTEX_LOCATION: "global",
        GOOGLE_VERTEX_LABELS_JSON: '{"team":"platform"}',
        GOOGLE_VERTEX_ADC_MANAGED: "1",
      });
      expect(await h.resolver.getProviderAuthenticationError(VERTEX_MODEL)).toBeNull();
    });

    it("keyless: never injects a stored service account or sets GOOGLE_APPLICATION_CREDENTIALS", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "google-vertex" });
      storeKeylessAccount({ project: "adc-project", location: "europe-west4" });
      storeServiceAccount({ project: "sa-project" });

      const env = await h.resolver.getUserEnvVars();
      expect(env).toEqual({
        GOOGLE_VERTEX_PROJECT: "adc-project",
        GOOGLE_VERTEX_LOCATION: "europe-west4",
        GOOGLE_VERTEX_ADC_MANAGED: "1",
      });
      expect(env).not.toHaveProperty("GOOGLE_VERTEX_CREDENTIALS_JSON");
      expect(env).not.toHaveProperty("GOOGLE_APPLICATION_CREDENTIALS");
    });

    it("a session pinned to the service account ignores a configured keyless account", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("api_key"));
      storeKeylessAccount({ project: "adc-project" });
      storeServiceAccount({ project: "sa-project" });

      const env = await h.resolver.getUserEnvVars();
      expect(env?.GOOGLE_VERTEX_PROJECT).toBe("sa-project");
      expect(env?.GOOGLE_VERTEX_CREDENTIALS_JSON).toBe('{"type":"service_account"}');
      expect(env).not.toHaveProperty("GOOGLE_VERTEX_ADC_MANAGED");
    });

    it("keyless: an unreadable configuration leaves the provider unauthenticated", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "google-vertex" });
      storedAccountCredentials.set(VERTEX_ACCOUNT_ID, {
        payload: { kind: "nonsense" },
        credentialSchemaVersion: 1,
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
      expect(await h.resolver.getProviderAuthenticationError(VERTEX_MODEL)).toContain(
        "Google Vertex AI"
      );
      expect(h.logs.some((entry) => entry.msg === "provider_account.config_unreadable")).toBe(true);
    });

    it("keyless: a disabled account fails the pre-spawn check in keyless words", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(vertexModes("provider_account"));
      h.db.accountRow = accountRow("disabled", { provider: "google-vertex" });
      expect(await h.resolver.getProviderAuthenticationError(VERTEX_MODEL)).toContain(
        "Google Vertex AI keyless access"
      );
    });
  });
  describe("amazon-bedrock credentials", () => {
    const BEDROCK_ACCOUNT_ID = "1".repeat(32);
    const BEDROCK_MODEL = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";

    function bedrockModes(mode: SessionProviderAuthMode) {
      return { ...API_KEY_MODES, "amazon-bedrock": mode } as const;
    }

    function storeKey(fields: Record<string, string> = {}) {
      storedProviderKeys.set("amazon-bedrock", {
        fields: { apiKey: "ABSKsecret", region: "eu-west-1", ...fields },
      });
    }

    function storeKeylessAccount(fields: Record<string, unknown>) {
      storedAccountCredentials.set(BEDROCK_ACCOUNT_ID, {
        payload: { kind: "aws_default_credentials", fields },
        credentialSchemaVersion: 1,
      });
    }

    it("api key: injects the bearer key and the app-owned region, no generic AWS names", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("api_key"));
      storeKey();

      const env = await h.resolver.getUserEnvVars();
      expect(env).toEqual({
        AWS_BEARER_TOKEN_BEDROCK: "ABSKsecret",
        AWS_BEDROCK_REGION: "eu-west-1",
      });
      expect(await h.resolver.getProviderAuthenticationError(BEDROCK_MODEL)).toBeNull();
    });

    it("api key: defaults the region, and resolves the default key with no snapshot row", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(API_KEY_MODES).filter(
        (row) => row.provider !== "amazon-bedrock"
      );
      storedProviderKeys.set("amazon-bedrock", { fields: { apiKey: "ABSKsecret" } });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        AWS_BEARER_TOKEN_BEDROCK: "ABSKsecret",
        AWS_BEDROCK_REGION: "us-east-1",
      });
    });

    it("never lets scoped secrets define the Bedrock names, but keeps generic AWS names", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("api_key"));
      h.db.globalSecretRows = await secretRows({
        AWS_BEARER_TOKEN_BEDROCK: "scoped",
        AWS_BEDROCK_REGION: "scoped",
        AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1",
        AWS_REGION: "mine",
        AWS_ACCESS_KEY_ID: "mine",
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toEqual({
        AWS_REGION: "mine",
        AWS_ACCESS_KEY_ID: "mine",
      });
    });

    it("reports an auth error for a Bedrock model without a key", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("api_key"));
      expect(await h.resolver.getProviderAuthenticationError(BEDROCK_MODEL)).toContain(
        "Amazon Bedrock"
      );
    });

    it("keyless: injects only the region plus the managed marker, never a key", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "amazon-bedrock" });
      storeKeylessAccount({ region: "us-west-2" });
      storeKey();

      const env = await h.resolver.getUserEnvVars();
      expect(env).toEqual({
        AWS_BEDROCK_REGION: "us-west-2",
        AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED: "1",
      });
      expect(env).not.toHaveProperty("AWS_BEARER_TOKEN_BEDROCK");
      expect(
        Object.keys(env ?? {}).filter((name) =>
          /^AWS_(ACCESS|SECRET|SESSION|PROFILE|ROLE|WEB|REGION)/.test(name)
        )
      ).toEqual([]);
      expect(await h.resolver.getProviderAuthenticationError(BEDROCK_MODEL)).toBeNull();
    });

    it("keyless: a stored configuration without a region is unreadable", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "amazon-bedrock" });
      storeKeylessAccount({});

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
    });

    it("a session pinned to the key ignores a configured keyless account", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("api_key"));
      storeKeylessAccount({ region: "us-west-2" });
      storeKey();

      const env = await h.resolver.getUserEnvVars();
      expect(env?.AWS_BEDROCK_REGION).toBe("eu-west-1");
      expect(env?.AWS_BEARER_TOKEN_BEDROCK).toBe("ABSKsecret");
      expect(env).not.toHaveProperty("AWS_BEDROCK_DEFAULT_CREDENTIALS_MANAGED");
    });

    it("keyless: an unreadable configuration leaves the provider unauthenticated", async () => {
      const h = makeHarness();
      h.db.providerAuthRows = providerAuthRows(bedrockModes("provider_account"));
      h.db.accountRow = accountRow("active", { provider: "amazon-bedrock" });
      storedAccountCredentials.set(BEDROCK_ACCOUNT_ID, {
        payload: { kind: "nonsense" },
        credentialSchemaVersion: 1,
      });

      await expect(h.resolver.getUserEnvVars()).resolves.toBeUndefined();
      expect(await h.resolver.getProviderAuthenticationError(BEDROCK_MODEL)).toContain(
        "Amazon Bedrock"
      );
    });
  });
});
