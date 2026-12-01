import { describe, expect, it } from "vitest";
import { MODEL_PROVIDERS } from "@open-inspect/shared/model-providers";
import type { SqlDatabase, SqlResult, SqlStatement } from "../db/sql-database";
import { getConnectedProviderIds, getModelProviderConnectionStatuses } from "./connection-status";

function database(input: {
  accounts?: Array<{ provider: string; accounts: number }>;
  secrets?: string[];
  fail?: boolean;
}): SqlDatabase {
  return {
    prepare(sql: string): SqlStatement {
      const statement: SqlStatement = {
        bind: () => statement,
        async first() {
          return null;
        },
        async all<T = Record<string, unknown>>(): Promise<SqlResult<T>> {
          if (input.fail) throw new Error("d1 unavailable");
          const rows = sql.includes("model_provider_accounts")
            ? (input.accounts ?? [])
            : (input.secrets ?? []).map((key) => ({ key }));
          return { results: rows as T[], meta: { changes: 0 } };
        },
        async run() {
          throw new Error("status reads must not write");
        },
      };
      return statement;
    },
    async batch<T = unknown>() {
      return [] as SqlResult<T>[];
    },
  };
}

describe("getModelProviderConnectionStatuses", () => {
  it("reports nothing connected on an empty workspace and hides noop", async () => {
    const statuses = await getModelProviderConnectionStatuses(database({}), {});
    expect(statuses.map((s) => s.id)).toEqual(
      MODEL_PROVIDERS.filter((p) => p.id !== "noop").map((p) => p.id)
    );
    expect(statuses.find((s) => s.id === "anthropic")).toEqual({
      id: "anthropic",
      subscription: { connected: false, accounts: 0 },
      apiKey: { configured: false },
    });
    expect(await getConnectedProviderIds(database({}), {})).toEqual([]);
  });

  it("counts active subscription accounts and returns null for absent methods", async () => {
    const statuses = await getModelProviderConnectionStatuses(
      database({ accounts: [{ provider: "openai", accounts: 2 }] }),
      {}
    );
    expect(statuses.find((s) => s.id === "openai")?.subscription).toEqual({
      connected: true,
      accounts: 2,
    });
    expect(statuses.find((s) => s.id === "deepseek")?.subscription).toBeNull();
  });

  it("detects API keys by global secret name, shared across providers using one key", async () => {
    const statuses = await getModelProviderConnectionStatuses(
      database({ secrets: ["OPENCODE_API_KEY", "UNRELATED"] }),
      {}
    );
    const configured = statuses.filter((s) => s.apiKey?.configured).map((s) => s.id);
    expect(configured).toEqual(["opencode", "opencode-go"]);
    expect(await getConnectedProviderIds(database({ secrets: ["OPENCODE_API_KEY"] }), {})).toEqual([
      "opencode",
      "opencode-go",
    ]);
  });

  it("includes noop only when enabled", async () => {
    const enabled = await getModelProviderConnectionStatuses(
      database({ secrets: ["NOOP_API_KEY"] }),
      { ENABLE_NOOP_PROVIDER: "true" }
    );
    expect(enabled.find((s) => s.id === "noop")).toEqual({
      id: "noop",
      subscription: null,
      apiKey: { configured: true },
    });
  });

  it("propagates storage failures", async () => {
    await expect(getModelProviderConnectionStatuses(database({ fail: true }), {})).rejects.toThrow(
      "d1 unavailable"
    );
  });
});
