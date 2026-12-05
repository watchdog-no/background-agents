import { describe, expect, it, vi } from "vitest";
import { MODEL_PROVIDERS } from "@open-inspect/shared/model-providers";
import type { SqlDatabase, SqlResult, SqlStatement } from "../db/sql-database";
import {
  createProviderConnectionsCache,
  getModelProviderConnectionStatuses,
  getProviderConnections,
  secretHint,
} from "./connection-status";

function database(input: {
  accounts?: Array<{ provider: string; accounts: number }>;
  apiKeys?: string[];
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
          const rows = sql.includes("auth_kind = 'api_key'")
            ? (input.apiKeys ?? []).map((provider) => ({ provider }))
            : (input.accounts ?? []);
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
    expect(await getProviderConnections(database({}), {})).toEqual([]);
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

  it("detects API keys by provider store rows, per provider", async () => {
    const statuses = await getModelProviderConnectionStatuses(
      database({ apiKeys: ["opencode"] }),
      {}
    );
    expect(statuses.filter((s) => s.apiKey?.configured).map((s) => s.id)).toEqual(["opencode"]);
    expect(await getProviderConnections(database({ apiKeys: ["deepseek"] }), {})).toEqual([
      { id: "deepseek", apiKey: true, subscription: false },
    ]);
  });

  it("includes noop only when enabled", async () => {
    const enabled = await getModelProviderConnectionStatuses(database({ apiKeys: ["noop"] }), {
      ENABLE_NOOP_PROVIDER: "true",
    });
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

describe("getProviderConnections", () => {
  it("reports both credential kinds per connected provider", async () => {
    expect(
      await getProviderConnections(
        database({ accounts: [{ provider: "anthropic", accounts: 1 }], apiKeys: ["openai"] }),
        {}
      )
    ).toEqual([
      { id: "openai", apiKey: true, subscription: false },
      { id: "anthropic", apiKey: false, subscription: true },
    ]);
  });
});

describe("createProviderConnectionsCache", () => {
  const connections = [{ id: "noop" as const, apiKey: true, subscription: false }];

  it("reads once per TTL and again after it expires", async () => {
    let now = 1_000;
    const read = vi.fn(async () => connections);
    const cached = createProviderConnectionsCache(read, { ttlMs: 100, now: () => now });
    expect(await cached()).toBe(connections);
    now += 99;
    expect(await cached()).toBe(connections);
    expect(read).toHaveBeenCalledTimes(1);
    now += 1;
    await cached();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("shares one read between concurrent callers", async () => {
    const read = vi.fn(async () => connections);
    const cached = createProviderConnectionsCache(read);
    await Promise.all([cached(), cached(), cached()]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed read", async () => {
    const read = vi
      .fn<() => Promise<typeof connections>>()
      .mockRejectedValueOnce(new Error("d1 unavailable"))
      .mockResolvedValueOnce(connections);
    const cached = createProviderConnectionsCache(read);
    await expect(cached()).rejects.toThrow("d1 unavailable");
    expect(await cached()).toBe(connections);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("secretHint", () => {
  it("shows the structural prefix, three characters, and the last four", () => {
    expect(secretHint(`sk-ant-svc-1YB${"x".repeat(80)}uQAA`)).toBe("sk-ant-svc-1YB...uQAA");
    expect(secretHint(`sk-proj-AbC${"x".repeat(40)}9z9z`)).toBe("sk-proj-AbC...9z9z");
  });

  it("gives no hint for short keys or keys without a prefix", () => {
    expect(secretHint("sk-short-1234567890")).toBeUndefined();
    expect(secretHint("a".repeat(40))).toBeUndefined();
  });

  it("supports the known provider prefixes", () => {
    expect(secretHint(`sk-ant-api03-AbC${"x".repeat(60)}9z9z`)).toBe("sk-ant-api03-AbC...9z9z");
    expect(secretHint(`sk-AbC${"x".repeat(40)}9z9z`)).toBe("sk-AbC...9z9z");
    expect(secretHint(`xai-AbC${"x".repeat(40)}9z9z`)).toBe("xai-AbC...9z9z");
  });

  it("does not treat a separator inside random characters as a prefix", () => {
    expect(secretHint("abcdefghijklmno_pqrstuvw")).toBeUndefined();
    expect(secretHint(`abcdefghijklmno_${"x".repeat(40)}`)).toBeUndefined();
    expect(secretHint(`AbCdEf-${"x".repeat(40)}`)).toBeUndefined();
  });

  it("gives no hint when too few characters would stay hidden", () => {
    expect(secretHint(`sk-${"x".repeat(21)}`)).toBeUndefined();
  });
});
