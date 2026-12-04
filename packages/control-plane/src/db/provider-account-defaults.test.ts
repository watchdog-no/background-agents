import { describe, expect, it, vi } from "vitest";
import { ProviderDefaultStore } from "./provider-account-defaults";
import type { SqlDatabase, SqlResult, SqlStatement } from "./sql-database";

function database(options: { first?: unknown; all?: unknown[] }) {
  const db: SqlDatabase = {
    prepare(): SqlStatement {
      const statement: SqlStatement = {
        bind: vi.fn(() => statement),
        async first<T = Record<string, unknown>>() {
          return (options.first as T | undefined) ?? null;
        },
        async all<T = Record<string, unknown>>(): Promise<SqlResult<T>> {
          return { results: (options.all ?? []) as T[], meta: { changes: 0 } };
        },
        run: vi.fn(async () => ({ results: [], meta: { changes: 0 } })),
      };
      return statement;
    },
    async batch<T = unknown>() {
      return [] as SqlResult<T>[];
    },
  };
  return db;
}

const validRow = {
  provider: "openai",
  provider_account_id: "first-account",
  default_api_key_account_id: null,
  created_by: null,
  updated_by: null,
  created_at: 1,
  updated_at: 2,
};

describe("ProviderDefaultStore", () => {
  it("returns a provider default row with nullable audit fields and existing text IDs", async () => {
    await expect(
      new ProviderDefaultStore(database({ first: validRow })).get("openai")
    ).resolves.toEqual({
      provider: "openai",
      providerAccountId: "first-account",
      defaultApiKeyAccountId: null,
      createdBy: null,
      updatedBy: null,
      createdAt: 1,
      updatedAt: 2,
    });
  });

  it("returns the default API key id alongside the default connection", async () => {
    await expect(
      new ProviderDefaultStore(
        database({ first: { ...validRow, default_api_key_account_id: "key-1" } })
      ).get("openai")
    ).resolves.toMatchObject({ defaultApiKeyAccountId: "key-1" });
  });

  it("rejects a partial persisted provider default row", async () => {
    await expect(
      new ProviderDefaultStore(database({ first: { provider: "openai" } })).get("openai")
    ).rejects.toThrow("Invalid provider default row");
  });

  it("rejects malformed provider default rows from list reads", async () => {
    await expect(
      new ProviderDefaultStore(
        database({ all: [{ ...validRow, provider: "unknown_provider" }] })
      ).list()
    ).rejects.toThrow("Invalid provider default row");
  });

  it("rejects invalid persisted audit and timestamp fields", async () => {
    await expect(
      new ProviderDefaultStore(database({ first: { ...validRow, created_by: "" } })).get("openai")
    ).rejects.toThrow("Invalid provider default row");

    await expect(
      new ProviderDefaultStore(database({ first: { ...validRow, created_at: -1 } })).get("openai")
    ).rejects.toThrow("Invalid provider default row");
  });

  it("rejects invalid audit and timestamp fields before writing", async () => {
    const store = new ProviderDefaultStore(database({}));

    await expect(store.set("openai", "account-auth", "", 1)).rejects.toThrow(
      "Invalid provider default write"
    );
    await expect(store.set("openai", "account-auth", null, -1)).rejects.toThrow(
      "Invalid provider default write"
    );
    expect(() => store.bindSetForFirstActiveAccount("account-auth", "openai", "", 1)).toThrow(
      "Invalid provider default write"
    );
  });

  it("keeps a legacy api_key policy's subscription default and flags it for unattended use", async () => {
    const legacy = { ...validRow, unattended_mode: "api_key" };
    await expect(
      new ProviderDefaultStore(database({ first: legacy })).lookup("openai")
    ).resolves.toMatchObject({
      default: { providerAccountId: "first-account" },
      legacyApiKeyOnly: true,
    });
    await expect(
      new ProviderDefaultStore(
        database({ first: { ...validRow, default_api_key_account_id: "first-account" } })
      ).lookup("openai")
    ).resolves.toMatchObject({ legacyApiKeyOnly: false });
    await expect(
      new ProviderDefaultStore(database({ all: [legacy] })).list()
    ).resolves.toHaveLength(1);
  });
});
