import { describe, expect, it } from "vitest";
import type { SqlDatabase, SqlStatement } from "../db/sql-database";
import {
  assertModelProviderSelectionUsable,
  assertProviderSelectionsFitHarness,
  parseAndValidateProviderSelections,
  ProviderSelectionError,
  selectSessionProviderSelections,
} from "./provider-selections";
import { ProviderAccountSelectionPolicyError } from "./selection-policy";

/** A database with no provider accounts or keys: every pinned id is "removed". */
function emptyDatabase(): SqlDatabase {
  return {
    prepare(): SqlStatement {
      const statement: SqlStatement = {
        bind: () => statement,
        first: async () => null,
        all: async () => ({ results: [], meta: { changes: 0 } }),
        run: async () => ({ results: [], meta: { changes: 0 } }),
      };
      return statement;
    },
    batch: async () => [],
  } as unknown as SqlDatabase;
}

/**
 * Like emptyDatabase, except that each provider in `keyProviders` has an active API key with an
 * id nobody pins: a keyless API-key selection for it runs on that key.
 */
function databaseWithKeysFor(keyProviders: string[]): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      let bound: unknown[] = [];
      const statement: SqlStatement = {
        bind: (...values: unknown[]) => {
          bound = values;
          return statement;
        },
        first: async () =>
          sql.includes("WHERE provider = ? AND auth_kind = 'api_key'") &&
          keyProviders.includes(String(bound[0]))
            ? { ok: 1 }
            : null,
        all: async () => ({ results: [], meta: { changes: 0 } }),
        run: async () => ({ results: [], meta: { changes: 0 } }),
      } as unknown as SqlStatement;
      return statement;
    },
    batch: async () => [],
  } as unknown as SqlDatabase;
}

const ACCOUNT_ID = "d".repeat(32);

describe("assertProviderSelectionsFitHarness", () => {
  it("rejects a subscription account the harness cannot use for a provider it runs", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).toThrow(ProviderSelectionError);
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).toThrow("choose an Anthropic API key or the default");
  });

  it("accepts modes the harness supports", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("claude", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
    expect(() =>
      assertProviderSelectionsFitHarness("opencode", {
        anthropic: { mode: "api_key" },
        openai: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
  });

  it("leaves selections for providers the harness does not run", () => {
    expect(() =>
      assertProviderSelectionsFitHarness("codex", {
        anthropic: { mode: "provider_account", accountId: ACCOUNT_ID },
      })
    ).not.toThrow();
  });
});

describe("selectSessionProviderSelections", () => {
  const removedOpenAI = { openai: { mode: "provider_account" as const, accountId: ACCOUNT_ID } };

  it("refuses a removed pin for the session model's provider", async () => {
    await expect(
      selectSessionProviderSelections(emptyDatabase(), removedOpenAI, "openai")
    ).rejects.toBeInstanceOf(ProviderAccountSelectionPolicyError);
  });

  it("drops a removed pin for another provider and keeps usable pins", async () => {
    await expect(
      selectSessionProviderSelections(
        databaseWithKeysFor(["xai"]),
        { ...removedOpenAI, xai: { mode: "api_key" } },
        "anthropic"
      )
    ).resolves.toEqual({ selections: { xai: { mode: "api_key" } }, dropped: ["openai"] });
    await expect(
      selectSessionProviderSelections(emptyDatabase(), removedOpenAI, "noop")
    ).resolves.toEqual({ selections: {}, dropped: ["openai"] });
  });

  it("refuses a keyless API-key pin for the model's provider when it has no API key", async () => {
    const refusal = await selectSessionProviderSelections(
      emptyDatabase(),
      { openai: { mode: "api_key" } },
      "openai"
    ).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect(refusal).toMatchObject({ status: 409 });
  });

  it("drops a keyless API-key pin for another provider with no API key", async () => {
    await expect(
      selectSessionProviderSelections(emptyDatabase(), { xai: { mode: "api_key" } }, "openai")
    ).resolves.toEqual({ selections: {}, dropped: ["xai"] });
  });
});

describe("parseAndValidateProviderSelections", () => {
  it("refuses to save a keyless API-key pin when the provider has no API key", async () => {
    const refusal = await parseAndValidateProviderSelections(emptyDatabase(), {
      anthropic: { mode: "api_key" },
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect((refusal as Error).message).toBe(
      "Selected anthropic authentication is an API key, but no anthropic API key is connected"
    );
  });

  it("saves a keyless API-key pin when the provider has an API key", async () => {
    await expect(
      parseAndValidateProviderSelections(databaseWithKeysFor(["anthropic"]), {
        anthropic: { mode: "api_key" },
      })
    ).resolves.toEqual({ anthropic: { mode: "api_key" } });
  });
});

describe("assertModelProviderSelectionUsable", () => {
  it("refuses a keyless API-key selection for the model's provider when it has no API key", async () => {
    await expect(
      assertModelProviderSelectionUsable(emptyDatabase(), { openai: { mode: "api_key" } }, "openai")
    ).rejects.toMatchObject({
      status: 409,
      message: "Selected openai authentication is an API key, but no openai API key is connected",
    });
  });

  it("accepts it when the provider has an API key", async () => {
    await expect(
      assertModelProviderSelectionUsable(
        databaseWithKeysFor(["openai"]),
        { openai: { mode: "api_key" } },
        "openai"
      )
    ).resolves.toBeUndefined();
  });

  it("leaves other providers' selections and non-subscription models alone", async () => {
    const selections = { xai: { mode: "api_key" as const } };
    await expect(
      assertModelProviderSelectionUsable(emptyDatabase(), selections, "openai")
    ).resolves.toBeUndefined();
    await expect(
      assertModelProviderSelectionUsable(emptyDatabase(), selections, "noop")
    ).resolves.toBeUndefined();
  });
});
