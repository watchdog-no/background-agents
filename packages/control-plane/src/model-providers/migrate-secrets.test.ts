import { fakeServiceAccountJson } from "../auth/google-service-account.test-support";
import { describe, expect, it } from "vitest";
import {
  planProviderSecretMigration,
  selectDeletions,
  type SecretCandidate,
} from "./migrate-secrets";

const g = (key: string, value: string): SecretCandidate => ({
  scope: { kind: "global" },
  key,
  value,
});
const repo = (key: string, value: string, id = "o/r"): SecretCandidate => ({
  scope: { kind: "repo", id, repoId: 1 },
  key,
  value,
});
const env = (key: string, value: string): SecretCandidate => ({
  scope: { kind: "environment", id: "env-1" },
  key,
  value,
});

describe("planProviderSecretMigration", () => {
  it("prefers the global value and keeps differing scoped values as leftovers", () => {
    const plan = planProviderSecretMigration([
      g("DEEPSEEK_API_KEY", "global"),
      repo("DEEPSEEK_API_KEY", "global"),
      env("DEEPSEEK_API_KEY", "other"),
    ]);
    expect(plan.migrate).toEqual([
      {
        provider: "deepseek",
        fields: { DEEPSEEK_API_KEY: "global" },
        sources: [{ envVar: "DEEPSEEK_API_KEY", scope: { kind: "global" } }],
      },
    ]);
    const { deletions, leftovers } = selectDeletions(plan, new Set(["deepseek"]));
    expect(deletions.map((d) => d.scope.kind)).toEqual(["global", "repo"]);
    expect(leftovers).toEqual([
      { scope: { kind: "environment", id: "env-1" }, key: "DEEPSEEK_API_KEY" },
    ]);
  });

  it("uses the single distinct scoped value when there is no global", () => {
    const plan = planProviderSecretMigration([
      repo("KIMI_API_KEY", "same", "o/a"),
      repo("KIMI_API_KEY", "same", "o/b"),
    ]);
    expect(plan.migrate[0].fields).toEqual({ KIMI_API_KEY: "same" });
    expect(selectDeletions(plan, new Set(["kimi-code-plan-global"])).deletions).toHaveLength(2);
  });

  it("reports conflicting scoped values without migrating or deleting, never with values", () => {
    const plan = planProviderSecretMigration([
      repo("XAI_API_KEY", "a", "o/a"),
      env("XAI_API_KEY", "b"),
    ]);
    expect(plan.migrate).toEqual([]);
    expect(plan.conflicts).toEqual([
      {
        provider: "xai",
        envVar: "XAI_API_KEY",
        scopes: [
          { kind: "repo", id: "o/a" },
          { kind: "environment", id: "env-1" },
        ],
      },
    ]);
    expect(JSON.stringify(plan.conflicts)).not.toMatch(/"a"|"b"/);
    expect(selectDeletions(plan, new Set()).deletions).toEqual([]);
  });

  it("deletes only for providers whose write succeeded", () => {
    const plan = planProviderSecretMigration([
      g("DEEPSEEK_API_KEY", "d"),
      g("OPENAI_API_KEY", "o"),
    ]);
    expect(plan.migrate.map((m) => m.provider).sort()).toEqual(["deepseek", "openai"]);
    const { deletions } = selectDeletions(plan, new Set(["deepseek"]));
    expect(deletions.map((d) => d.key)).toEqual(["DEEPSEEK_API_KEY"]);
  });

  it("waits for every provider sharing an env var before deleting it", () => {
    const plan = planProviderSecretMigration([g("OPENCODE_API_KEY", "k")]);
    expect(plan.migrate.map((m) => m.provider).sort()).toEqual(["opencode", "opencode-go"]);
    expect(selectDeletions(plan, new Set(["opencode"])).deletions).toEqual([]);
    expect(selectDeletions(plan, new Set(["opencode", "opencode-go"])).deletions).toHaveLength(1);
  });

  it("is idempotent: an already configured provider is not overwritten, duplicates are removed", () => {
    const stored = new Map([["deepseek" as const, { DEEPSEEK_API_KEY: "stored" }]]);
    const plan = planProviderSecretMigration(
      [g("DEEPSEEK_API_KEY", "stored"), repo("DEEPSEEK_API_KEY", "different")],
      stored
    );
    expect(plan.migrate).toEqual([]);
    expect(plan.skipped).toEqual([{ provider: "deepseek", reason: "already_configured" }]);
    const { deletions, leftovers } = selectDeletions(plan, new Set(["deepseek"]));
    expect(deletions.map((d) => d.scope.kind)).toEqual(["global"]);
    expect(leftovers.map((l) => l.scope.kind)).toEqual(["repo"]);
  });

  it("plans nothing when no provider secrets exist", () => {
    const plan = planProviderSecretMigration([g("UNRELATED", "x")]);
    expect(plan.migrate).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });
});

describe("google-vertex migration", () => {
  it("never migrates a key/value env var, though its name stays reserved", () => {
    const plan = planProviderSecretMigration([
      g("GOOGLE_VERTEX_LABELS_JSON", '{"team":"a"}'),
      g("GOOGLE_VERTEX_PROJECT", "proj"),
    ]);
    // The service account JSON never existed as a secret, so the provider is incomplete.
    expect(plan.migrate).toEqual([]);
    expect(plan.skipped).toEqual([{ provider: "google-vertex", reason: "incomplete" }]);
    expect(selectDeletions(plan, new Set()).deletions).toEqual([]);
  });

  it("skips a structurally invalid service account and leaves every secret untouched", () => {
    const plan = planProviderSecretMigration([
      g("GOOGLE_VERTEX_CREDENTIALS_JSON", "{}"),
      g("GOOGLE_VERTEX_PROJECT", "proj"),
    ]);
    expect(plan.migrate).toEqual([]);
    expect(plan.skipped).toEqual([{ provider: "google-vertex", reason: "invalid" }]);
    expect(selectDeletions(plan, new Set(["google-vertex"])).deletions).toEqual([]);
  });

  it("leaves a labels secret in place even when the rest of the provider migrates", async () => {
    const serviceAccountJson = await fakeServiceAccountJson();
    const plan = planProviderSecretMigration([
      g("GOOGLE_VERTEX_CREDENTIALS_JSON", serviceAccountJson),
      g("GOOGLE_VERTEX_PROJECT", "proj"),
      g("GOOGLE_VERTEX_LABELS_JSON", '{"team":"a"}'),
    ]);
    expect(plan.migrate).toHaveLength(1);
    expect(plan.migrate[0].fields).toEqual({ serviceAccountJson, project: "proj" });
    const { deletions } = selectDeletions(plan, new Set(["google-vertex"]));
    expect(deletions.map((d) => d.key).sort()).toEqual([
      "GOOGLE_VERTEX_CREDENTIALS_JSON",
      "GOOGLE_VERTEX_PROJECT",
    ]);
  });
});

describe("amazon-bedrock migration", () => {
  it("migrates a well-formed key with its region", () => {
    const plan = planProviderSecretMigration([
      g("AWS_BEARER_TOKEN_BEDROCK", "ABSKabc123"),
      g("AWS_BEDROCK_REGION", "eu-west-1"),
    ]);
    expect(plan.skipped).toEqual([]);
    expect(plan.migrate).toHaveLength(1);
    expect(plan.migrate[0].provider).toBe("amazon-bedrock");
    expect(plan.migrate[0].fields).toEqual({ apiKey: "ABSKabc123", region: "eu-west-1" });
  });

  it("skips a key without a region, which is required", () => {
    const plan = planProviderSecretMigration([
      g("AWS_BEARER_TOKEN_BEDROCK", "bedrock-api-key-abc"),
    ]);
    expect(plan.migrate).toEqual([]);
    expect(plan.skipped).toEqual([{ provider: "amazon-bedrock", reason: "incomplete" }]);
  });

  it("skips a key with whitespace or a bad region and leaves the secrets untouched", () => {
    for (const secrets of [
      [g("AWS_BEARER_TOKEN_BEDROCK", "not a key"), g("AWS_BEDROCK_REGION", "us-east-1")],
      [g("AWS_BEARER_TOKEN_BEDROCK", "ABSK\u200bkey"), g("AWS_BEDROCK_REGION", "us-east-1")],
      [g("AWS_BEARER_TOKEN_BEDROCK", "ABSKabc"), g("AWS_BEDROCK_REGION", "evil.com/x")],
      [g("AWS_BEARER_TOKEN_BEDROCK", "ABSKabc"), g("AWS_BEDROCK_REGION", "mars-north-1")],
    ]) {
      const plan = planProviderSecretMigration(secrets);
      expect(plan.migrate).toEqual([]);
      expect(plan.skipped).toEqual([{ provider: "amazon-bedrock", reason: "invalid" }]);
      expect(selectDeletions(plan, new Set(["amazon-bedrock"])).deletions).toEqual([]);
    }
  });

  it("is incomplete without a key", () => {
    const plan = planProviderSecretMigration([g("AWS_BEDROCK_REGION", "us-east-1")]);
    expect(plan.skipped).toEqual([{ provider: "amazon-bedrock", reason: "incomplete" }]);
  });
});
