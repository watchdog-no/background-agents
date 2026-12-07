import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import {
  createProviderApiKey,
  deleteProviderApiKey,
  listConfiguredApiKeyProviders,
  listProviderApiKeys,
  mergeProviderApiKey,
  readProviderApiKey,
} from "../../src/db/provider-api-keys";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { cleanD1TablesWithoutProviders } from "./cleanup";
import { serviceFetch, serviceFetchWithBindings, sqlDatabase } from "./helpers";
import { fakeServiceAccountJson } from "../../src/auth/google-service-account.test-support";

const SECRET = "sk-integration-secret-value";
const actor = { userId: null };

/** Keys created in the same millisecond tie on created_at, so ordered tests separate creations. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

function db() {
  return sqlDatabase(env.DB);
}

async function api(path: string, method: string, body?: unknown) {
  return serviceFetch(`https://test.local${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function defaultRow(provider: string) {
  return env.DB.prepare(
    "SELECT provider_account_id AS connection, default_api_key_account_id AS key FROM model_provider_account_defaults WHERE provider = ?"
  )
    .bind(provider)
    .first<{ connection: string; key: string | null }>();
}

async function insertSubscriptionAccount(id: string, provider: string) {
  await env.DB.prepare(
    `INSERT INTO model_provider_accounts
       (id, provider, display_name, status, created_at, updated_at)
     VALUES (?, ?, 'Sub', 'active', 1, 1)`
  )
    .bind(id, provider)
    .run();
}

describe("provider API key store", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  it("round-trips an encrypted payload and keeps ciphertext free of the secret", async () => {
    const id = await createProviderApiKey(
      db(),
      env,
      "noop",
      { NOOP_API_KEY: SECRET, project: "p1" },
      actor
    );
    expect(await readProviderApiKey(db(), env, "noop", id)).toEqual({
      id,
      fields: { NOOP_API_KEY: SECRET, project: "p1" },
      displayName: "API key",
    });
    const row = await env.DB.prepare(
      "SELECT encrypted_payload FROM model_provider_account_credentials"
    ).first<{ encrypted_payload: string }>();
    expect(row?.encrypted_payload).not.toContain(SECRET);
    expect(await listConfiguredApiKeyProviders(db())).toEqual(["noop"]);
  });

  it("holds several keys per provider with generated, unique names", async () => {
    const a = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "a" }, actor);
    await tick();
    const b = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "b" }, actor);
    await tick();
    const c = await createProviderApiKey(
      db(),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "c" },
      actor,
      "Team key"
    );
    const keys = await listProviderApiKeys(db(), env, "deepseek");
    expect(keys.map((key) => key.displayName)).toEqual(["API key", "API key 2", "Team key"]);
    expect(keys.map((key) => key.accountId).sort()).toEqual([a, b, c].sort());
    expect(keys.map((key) => key.isDefault)).toEqual([true, false, false]);
  });

  it("makes the first key the default API key and default connection only", async () => {
    const first = await createProviderApiKey(
      db(),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "a" },
      actor
    );
    await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "b" }, actor);
    expect(await defaultRow("deepseek")).toEqual({ connection: first, key: first });
  });

  it("keeps a subscription default and adds the first key as the default API key", async () => {
    await insertSubscriptionAccount("c".repeat(32), "openai");
    await new ProviderDefaultStore(db()).set("openai", "c".repeat(32), null);
    const key = await createProviderApiKey(db(), env, "openai", { OPENAI_API_KEY: "a" }, actor);
    expect(await defaultRow("openai")).toEqual({ connection: "c".repeat(32), key });
  });

  it("reads the default key when no id is given and falls back to the oldest", async () => {
    const a = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "a" }, actor);
    await tick();
    const b = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "b" }, actor);
    expect((await readProviderApiKey(db(), env, "deepseek"))?.id).toBe(a);
    await new ProviderDefaultStore(db()).setDefaultApiKey("deepseek", b, null);
    expect((await readProviderApiKey(db(), env, "deepseek"))?.id).toBe(b);
    await env.DB.prepare("DELETE FROM model_provider_account_defaults").run();
    expect((await readProviderApiKey(db(), env, "deepseek"))?.id).toBe(a);
  });

  it("accepts non-subscription provider ids and rejects unknown auth kinds", async () => {
    const insert = (id: string, provider: string, kind: string, archivedAt: number | null) =>
      env.DB.prepare(
        `INSERT INTO model_provider_accounts
           (id, provider, display_name, status, auth_kind, created_at, updated_at, archived_at)
         VALUES (?, ?, 'k', 'active', ?, 1, 1, ?)`
      )
        .bind(id, provider, kind, archivedAt)
        .run();
    await insert("a1", "amazon-bedrock", "api_key", null);
    await insert("a2", "amazon-bedrock", "api_key", null); // no one-key-per-provider index
    await insert("a4", "amazon-bedrock", "subscription", null);
    await expect(insert("a5", "deepseek", "bogus", null)).rejects.toThrow(/CHECK/);
  });

  it("merge keeps omitted secrets, targets one key, and requires it to exist", async () => {
    await expect(
      mergeProviderApiKey(db(), env, "noop", "missing", { project: "x" }, actor)
    ).rejects.toThrow(/No such API key/);
    const a = await createProviderApiKey(
      db(),
      env,
      "noop",
      { NOOP_API_KEY: SECRET, project: "p1" },
      actor
    );
    const b = await createProviderApiKey(db(), env, "noop", { NOOP_API_KEY: "other" }, actor);
    await mergeProviderApiKey(
      db(),
      env,
      "noop",
      a,
      { project: "p2", labels: { team: "a" } },
      actor
    );
    expect((await readProviderApiKey(db(), env, "noop", a))?.fields).toEqual({
      NOOP_API_KEY: SECRET,
      project: "p2",
      labels: { team: "a" },
    });
    expect((await readProviderApiKey(db(), env, "noop", b))?.fields).toEqual({
      NOOP_API_KEY: "other",
    });
  });

  it("clears optional fields with empty strings on create and merge", async () => {
    const id = await createProviderApiKey(
      db(),
      env,
      "noop",
      { NOOP_API_KEY: SECRET, project: "p1", region: "test", labels: { a: "b" } },
      actor
    );
    await mergeProviderApiKey(db(), env, "noop", id, { project: "", labels: "" }, actor);
    expect((await readProviderApiKey(db(), env, "noop", id))?.fields).toEqual({
      NOOP_API_KEY: SECRET,
      region: "test",
    });
    const other = await createProviderApiKey(
      db(),
      env,
      "noop",
      { NOOP_API_KEY: SECRET, region: "" },
      actor
    );
    expect((await readProviderApiKey(db(), env, "noop", other))?.fields).toEqual({
      NOOP_API_KEY: SECRET,
    });
  });

  it("deletes one key and its ciphertext", async () => {
    expect(await deleteProviderApiKey(db(), env, "noop", "missing")).toBe(false);
    const a = await createProviderApiKey(db(), env, "noop", { NOOP_API_KEY: SECRET }, actor);
    const b = await createProviderApiKey(db(), env, "noop", { NOOP_API_KEY: "b" }, actor);
    expect(await deleteProviderApiKey(db(), env, "noop", b)).toBe(true);
    expect(await readProviderApiKey(db(), env, "noop", b)).toBeNull();
    expect((await readProviderApiKey(db(), env, "noop", a))?.id).toBe(a);
    const left = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM model_provider_account_credentials"
    ).first<{ n: number }>();
    expect(left?.n).toBe(1);
    expect(await defaultRow("noop")).toEqual({ connection: a, key: a });
  });

  it("promotes the oldest remaining key when the default key is deleted", async () => {
    const a = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "a" }, actor);
    await tick();
    const b = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "b" }, actor);
    await tick();
    const c = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "c" }, actor);
    await new ProviderDefaultStore(db()).setDefaultApiKey("deepseek", c, null);
    expect(await defaultRow("deepseek")).toEqual({ connection: c, key: c });
    expect(await deleteProviderApiKey(db(), env, "deepseek", c)).toBe(true);
    expect(await defaultRow("deepseek")).toEqual({ connection: a, key: a });
    expect(await deleteProviderApiKey(db(), env, "deepseek", a)).toBe(true);
    expect(await defaultRow("deepseek")).toEqual({ connection: b, key: b });
    expect(await deleteProviderApiKey(db(), env, "deepseek", b)).toBe(true);
    expect(await defaultRow("deepseek")).toBeNull();
  });

  it("keeps a subscription default connection when the default key is deleted", async () => {
    await insertSubscriptionAccount("c".repeat(32), "openai");
    await new ProviderDefaultStore(db()).set("openai", "c".repeat(32), null);
    const a = await createProviderApiKey(db(), env, "openai", { OPENAI_API_KEY: "a" }, actor);
    const b = await createProviderApiKey(db(), env, "openai", { OPENAI_API_KEY: "b" }, actor);
    expect(await deleteProviderApiKey(db(), env, "openai", a)).toBe(true);
    expect(await defaultRow("openai")).toEqual({ connection: "c".repeat(32), key: b });
    expect(await deleteProviderApiKey(db(), env, "openai", b)).toBe(true);
    expect(await defaultRow("openai")).toEqual({ connection: "c".repeat(32), key: null });
  });

  it("does not touch defaults when a subscription id is deleted as an API key", async () => {
    const sub = "c".repeat(32);
    await insertSubscriptionAccount(sub, "openai");
    await new ProviderDefaultStore(db()).set("openai", sub, null);
    const key = await createProviderApiKey(db(), env, "openai", { OPENAI_API_KEY: "a" }, actor);
    const before = await defaultRow("openai");
    expect(before).toEqual({ connection: sub, key });
    expect(await deleteProviderApiKey(db(), env, "openai", sub)).toBe(false);
    expect(await defaultRow("openai")).toEqual(before);
    expect((await api(`/model-providers/openai/api-keys/${sub}`, "DELETE")).status).toBe(404);
    expect(await defaultRow("openai")).toEqual(before);
  });

  it("lists an undecryptable key as unreadable beside a good one, and deletes it", async () => {
    const good = await createProviderApiKey(
      db(),
      env,
      "deepseek",
      { DEEPSEEK_API_KEY: "g" },
      actor
    );
    await tick();
    const bad = await createProviderApiKey(db(), env, "deepseek", { DEEPSEEK_API_KEY: "b" }, actor);
    await env.DB.prepare(
      "UPDATE model_provider_account_credentials SET encrypted_payload = 'garbage' WHERE provider_account_id = ?"
    )
      .bind(bad)
      .run();
    const status = await (
      await api("/model-providers", "GET")
    ).json<{ providers: ModelProviderConnectionStatus[] }>();
    const keys = status.providers.find((p) => p.id === "deepseek")?.apiKey?.keys;
    expect(keys).toEqual([
      expect.objectContaining({ id: good, isDefault: true, fields: expect.any(Object) }),
      {
        id: bad,
        displayName: "API key 2",
        isDefault: false,
        createdAt: expect.any(Number),
        fields: {},
        unreadable: true,
      },
    ]);
    expect(keys?.[0]).not.toHaveProperty("unreadable");
    expect((await api(`/model-providers/deepseek/api-keys/${bad}`, "DELETE")).status).toBe(204);
    expect(await listProviderApiKeys(db(), env, "deepseek")).toHaveLength(1);
  });

  it("lists keys in the defaults API and the status, not as subscription accounts", async () => {
    const key = await createProviderApiKey(
      db(),
      env,
      "anthropic",
      { ANTHROPIC_API_KEY: SECRET },
      actor
    );
    const list = await api("/model-provider-accounts?provider=anthropic", "GET");
    expect(await list.json()).toEqual({ accounts: [] });
    const defaults = await (
      await api("/model-provider-account-defaults", "GET")
    ).json<{
      defaults: Array<{
        provider: string;
        providerAccountId: string;
        defaultApiKeyAccountId: string;
      }>;
    }>();
    expect(defaults.defaults).toMatchObject([
      { provider: "anthropic", providerAccountId: key, defaultApiKeyAccountId: key },
    ]);
    const status = await api("/model-providers", "GET");
    const providers = (await status.json<{ providers: ModelProviderConnectionStatus[] }>())
      .providers;
    expect(providers.find((p) => p.id === "anthropic")).toMatchObject({
      subscription: { connected: false, accounts: 0 },
      apiKey: { configured: true },
    });
  });
});

describe("provider API key routes", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  async function create(provider: string, fields: Record<string, string>, displayName?: string) {
    await tick();
    const response = await api(`/model-providers/${provider}/api-keys`, "POST", {
      fields,
      displayName,
    });
    expect(response.status).toBe(201);
    return (await response.json<{ keyId: string }>()).keyId;
  }

  it("POST stores and returns the key id, GET never leaks secrets, PATCH keeps them, DELETE removes", async () => {
    const post = await api("/model-providers/deepseek/api-keys", "POST", {
      fields: { DEEPSEEK_API_KEY: SECRET },
    });
    expect(post.status).toBe(201);
    expect(post.headers.get("Cache-Control")).toBe("private, no-store");
    const postText = await post.text();
    expect(postText).not.toContain(SECRET);
    const body = JSON.parse(postText);
    expect(body.provider).toMatchObject({
      id: "deepseek",
      apiKey: {
        configured: true,
        keys: [
          {
            id: body.keyId,
            displayName: "API key",
            isDefault: true,
            fields: { DEEPSEEK_API_KEY: { kind: "secret", set: true } },
          },
        ],
      },
    });

    const path = `/model-providers/deepseek/api-keys/${body.keyId}`;
    expect((await api(path, "PATCH", { fields: {} })).status).toBe(200);
    expect((await readProviderApiKey(db(), env, "deepseek", body.keyId))?.fields).toEqual({
      DEEPSEEK_API_KEY: SECRET,
    });
    expect(await (await api("/model-providers", "GET")).text()).not.toContain(SECRET);

    expect((await api(path, "DELETE")).status).toBe(204);
    expect((await api(path, "DELETE")).status).toBe(404);
    expect((await api(path, "PATCH", { fields: {} })).status).toBe(404);
  });

  it("adds a second key with a generated or supplied name and lists both", async () => {
    const first = await create("deepseek", { DEEPSEEK_API_KEY: "key-one-value" });
    const second = await create("deepseek", { DEEPSEEK_API_KEY: "key-two-value" });
    const third = await create("deepseek", { DEEPSEEK_API_KEY: "key-three-value" }, " CI ");
    const status = await (
      await api("/model-providers", "GET")
    ).json<{
      providers: ModelProviderConnectionStatus[];
    }>();
    const keys = status.providers.find((p) => p.id === "deepseek")?.apiKey?.keys;
    expect(keys?.map((key) => [key.id, key.displayName, key.isDefault])).toEqual([
      [first, "API key", true],
      [second, "API key 2", false],
      [third, "CI", false],
    ]);
  });

  it("PATCH renames one key and leaves the others alone, secrets stay hidden", async () => {
    const a = await create("deepseek", { DEEPSEEK_API_KEY: SECRET });
    const b = await create("deepseek", { DEEPSEEK_API_KEY: "other-secret-value" });
    const renamed = await api(`/model-providers/deepseek/api-keys/${a}`, "PATCH", {
      displayName: "  Team key  ",
    });
    expect(renamed.status).toBe(200);
    const text = await renamed.text();
    expect(text).not.toContain(SECRET);
    expect(
      JSON.parse(text).provider.apiKey.keys.map((key: { displayName: string }) => key.displayName)
    ).toEqual(["Team key", "API key 2"]);
    expect((await readProviderApiKey(db(), env, "deepseek", a))?.fields).toEqual({
      DEEPSEEK_API_KEY: SECRET,
    });

    const both = await api(`/model-providers/deepseek/api-keys/${b}`, "PATCH", {
      displayName: "Renamed",
      fields: { DEEPSEEK_API_KEY: "third-secret-value" },
    });
    expect(both.status).toBe(200);
    expect(await readProviderApiKey(db(), env, "deepseek", b)).toEqual({
      id: b,
      fields: { DEEPSEEK_API_KEY: "third-secret-value" },
      displayName: "Renamed",
    });
  });

  it("validates API key rename requests", async () => {
    const missing = `/model-providers/deepseek/api-keys/${"0".repeat(32)}`;
    expect((await api(missing, "PATCH", { displayName: "x" })).status).toBe(404);
    const id = await create("deepseek", { DEEPSEEK_API_KEY: SECRET });
    const path = `/model-providers/deepseek/api-keys/${id}`;
    for (const body of [{}, { displayName: "   " }, { displayName: "a".repeat(101) }]) {
      expect((await api(path, "PATCH", body)).status).toBe(400);
    }
    expect((await api("/model-providers/deepseek/api-keys/not-an-id", "PATCH", {})).status).toBe(
      400
    );
    expect((await readProviderApiKey(db(), env, "deepseek", id))?.displayName).toBe("API key");
  });

  it("rejects invalid fields, unknown providers, hidden noop and the old singular routes", async () => {
    const post = (provider: string, body: unknown) =>
      api(`/model-providers/${provider}/api-keys`, "POST", body);
    expect((await post("deepseek", { fields: {} })).status).toBe(400);
    expect(
      (await post("deepseek", { fields: { DEEPSEEK_API_KEY: SECRET, extra: "x" } })).status
    ).toBe(400);
    expect((await post("nope", { fields: { X: "y" } })).status).toBe(400);
    const hiddenNoop = await serviceFetchWithBindings(
      { ENABLE_NOOP_PROVIDER: undefined },
      "https://test.local/model-providers/noop/api-keys",
      { method: "POST", body: JSON.stringify({ fields: { NOOP_API_KEY: "k" } }) }
    );
    expect(hiddenNoop.status).toBe(400);
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect((await api("/model-providers/deepseek/api-key", method, {})).status).toBe(404);
    }
  });

  it("verifies a stored key, optionally with edits, and an unsaved key", async () => {
    const missing = `/model-providers/deepseek/api-keys/${"0".repeat(32)}/verify`;
    expect((await api(missing, "POST", {})).status).toBe(404);
    const id = await create("deepseek", { DEEPSEEK_API_KEY: SECRET });
    const verify = await api(`/model-providers/deepseek/api-keys/${id}/verify`, "POST", {});
    expect(verify.status).toBe(200);
    expect(await verify.json()).toEqual({ ok: true }); // no validator for deepseek

    const opencode = await create("opencode", { OPENCODE_API_KEY: SECRET });
    const verifyPath = `/model-providers/opencode/api-keys/${opencode}/verify`;
    // Empty supplied fields reuse the stored secret.
    expect(await (await api(verifyPath, "POST", { fields: {} })).json()).toEqual({ ok: true });
    // A required secret cleared by "" is invalid, not silently dropped.
    expect((await api(verifyPath, "POST", { fields: { OPENCODE_API_KEY: "" } })).status).toBe(400);

    const unsaved = await api("/model-providers/deepseek/api-keys/verify", "POST", {
      fields: { DEEPSEEK_API_KEY: SECRET },
    });
    expect(await unsaved.json()).toEqual({ ok: true });
    expect(
      (await api("/model-providers/deepseek/api-keys/verify", "POST", { fields: {} })).status
    ).toBe(400);
  });

  it("sets the default connection to any key and the default API key separately", async () => {
    await insertSubscriptionAccount("c".repeat(32), "openai");
    const a = await create("openai", { OPENAI_API_KEY: "key-a-value" });
    const b = await create("openai", { OPENAI_API_KEY: "key-b-value" });
    expect(await defaultRow("openai")).toEqual({ connection: a, key: a });

    const toSubscription = await api("/model-provider-account-defaults/openai", "PUT", {
      providerAccountId: "c".repeat(32),
    });
    expect(toSubscription.status).toBe(200);
    expect(await defaultRow("openai")).toEqual({ connection: "c".repeat(32), key: a });

    expect(
      (await api("/model-provider-account-defaults/openai/api-key", "PUT", { keyId: b })).status
    ).toBe(200);
    // The default connection is a subscription account, so it stays.
    expect(await defaultRow("openai")).toEqual({ connection: "c".repeat(32), key: b });

    expect(
      (await api("/model-provider-account-defaults/openai", "PUT", { providerAccountId: a })).status
    ).toBe(200);
    // Choosing a key as the default connection also makes it the default API key.
    expect(await defaultRow("openai")).toEqual({ connection: a, key: a });

    expect(
      (await api("/model-provider-account-defaults/openai/api-key", "PUT", { keyId: b })).status
    ).toBe(200);
    // A key default connection follows the default API key.
    expect(await defaultRow("openai")).toEqual({ connection: b, key: b });

    for (const keyId of ["c".repeat(32), "9".repeat(32)]) {
      expect(
        (await api("/model-provider-account-defaults/openai/api-key", "PUT", { keyId })).status
      ).toBe(404);
    }
    expect(
      (
        await api("/model-provider-account-defaults/openai", "PUT", {
          providerAccountId: "9".repeat(32),
        })
      ).status
    ).toBe(404);
  });

  it("requires a human principal", async () => {
    const response = await serviceFetch("https://test.local/model-providers/deepseek/api-keys", {
      method: "POST",
      service: "linear-bot",
      body: JSON.stringify({ fields: { DEEPSEEK_API_KEY: SECRET } }),
    });
    expect(response.status).toBe(403);
  });
});

describe("google-vertex service account routes", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  const path = "/model-providers/google-vertex/api-keys";

  async function fields(overrides: Record<string, unknown> = {}) {
    return {
      serviceAccountJson: await fakeServiceAccountJson(),
      project: "demo-project",
      location: "europe-west4",
      labels: { team: "platform" },
      ...overrides,
    };
  }

  it("stores the service account with project, location and labels and never returns the secret", async () => {
    const body = await fields();
    const post = await api(path, "POST", { fields: body });
    expect(post.status).toBe(201);
    const text = await post.text();
    expect(text).not.toContain("BEGIN PRIVATE KEY");
    const created = JSON.parse(text) as {
      keyId: string;
      provider: { apiKey: { keys: Array<{ fields: Record<string, unknown> }> } };
    };
    expect(created.provider.apiKey.keys[0].fields).toMatchObject({
      serviceAccountJson: { kind: "secret", set: true },
      project: { kind: "value", value: "demo-project" },
      location: { kind: "value", value: "europe-west4" },
      labels: { kind: "value", value: { team: "platform" } },
    });
    expect((await readProviderApiKey(db(), env, "google-vertex", created.keyId))?.fields).toEqual(
      body
    );
    expect(await (await api("/model-providers", "GET")).text()).not.toContain("BEGIN PRIVATE KEY");
  });

  it.each([
    ["malformed JSON", { serviceAccountJson: "{nope" }],
    ["a workload identity file", { serviceAccountJson: '{"type":"external_account"}' }],
    ["an unsafe location", { location: "evil.com/x" }],
    ["a bad project id", { project: "Not A Project" }],
  ])("refuses %s at save time without storing anything", async (_name, override) => {
    const post = await api(path, "POST", { fields: await fields(override) });
    expect(post.status).toBe(400);
    expect(await listProviderApiKeys(db(), env, "google-vertex")).toEqual([]);
  });

  it("refuses an invalid label through the shared schema before the hook", async () => {
    const post = await api(path, "POST", { fields: await fields({ labels: { team: "Upper" } }) });
    expect(post.status).toBe(400);
  });

  it("checks a PATCH as sent: a bad new location is refused, a label edit keeps the secret", async () => {
    const created = await api(path, "POST", { fields: await fields() });
    const { keyId } = await created.json<{ keyId: string }>();
    expect(
      (await api(`${path}/${keyId}`, "PATCH", { fields: { location: "evil.com/x" } })).status
    ).toBe(400);
    const patched = await api(`${path}/${keyId}`, "PATCH", {
      fields: { labels: { team: "data" } },
    });
    expect(patched.status).toBe(200);
    const stored = await readProviderApiKey(db(), env, "google-vertex", keyId);
    expect(stored?.fields.labels).toEqual({ team: "data" });
    expect(typeof stored?.fields.serviceAccountJson).toBe("string");
  });

  type Listed = {
    keyId?: string;
    provider: {
      apiKey: {
        keys: Array<{
          id: string;
          displayName: string;
          fields: Record<string, Record<string, unknown>>;
        }>;
      };
    };
  };

  it("names the key from the service account email and identifies it by private_key_id", async () => {
    const post = await api(path, "POST", {
      fields: await fields({
        serviceAccountJson: await fakeServiceAccountJson({
          client_email: "vertex-runner@my-proj.iam.gserviceaccount.com",
          private_key_id: "key-id-1",
        }),
      }),
    });
    const text = await post.text();
    const created = JSON.parse(text) as Listed;
    const [key] = created.provider.apiKey.keys;
    expect(key.displayName).toBe("vertex-runner@my-proj");
    expect(key.fields.serviceAccountJson).toEqual({
      kind: "secret",
      set: true,
      keyId: "key-id-1",
      projectId: "demo-project",
    });
    expect(text).not.toContain("last4");
    expect(text).not.toContain("BEGIN PRIVATE KEY");
    expect(text).not.toContain("token_uri");
  });

  it("de-duplicates a derived name, and keeps an explicit one", async () => {
    const first = await api(path, "POST", { fields: await fields() });
    expect(first.status).toBe(201);
    await tick();
    const second = await api(path, "POST", { fields: await fields() });
    const names = (await second.json<Listed>()).provider.apiKey.keys.map((k) => k.displayName);
    expect(names).toEqual(["svc@demo-project", "svc@demo-project 2"]);
    const named = await api(path, "POST", { fields: await fields(), displayName: "Prod SA" });
    expect((await named.json<Listed>()).provider.apiKey.keys.map((k) => k.displayName)).toContain(
      "Prod SA"
    );
  });

  it("renames an auto-derived name when the JSON is replaced, but not a chosen one", async () => {
    const replacement = await fakeServiceAccountJson({
      client_email: "other@demo-project.iam.gserviceaccount.com",
      private_key_id: "key-id-2",
    });
    const auto = await (await api(path, "POST", { fields: await fields() })).json<Listed>();
    const patched = await api(`${path}/${auto.keyId}`, "PATCH", {
      fields: { serviceAccountJson: replacement },
    });
    const [autoKey] = (await patched.json<Listed>()).provider.apiKey.keys;
    expect(autoKey.displayName).toBe("other@demo-project");
    expect(autoKey.fields.serviceAccountJson.keyId).toBe("key-id-2");

    // A de-duplicated derived name ("x 2") follows the replacement too.
    await tick();
    const first = await api(path, "POST", { fields: await fields() });
    expect(first.status).toBe(201);
    await tick();
    const dup = await (await api(path, "POST", { fields: await fields() })).json<Listed>();
    expect(dup.provider.apiKey.keys.at(-1)!.displayName).toBe("svc@demo-project 2");
    const patchedDup = await api(`${path}/${dup.keyId}`, "PATCH", {
      fields: { serviceAccountJson: replacement },
    });
    expect(
      (await patchedDup.json<Listed>()).provider.apiKey.keys.find((k) => k.id === dup.keyId)!
        .displayName
    ).toBe("other@demo-project 2");

    await tick();
    const chosen = await (
      await api(path, "POST", { fields: await fields(), displayName: "Prod SA" })
    ).json<Listed>();
    await api(`${path}/${chosen.keyId}`, "PATCH", { fields: { serviceAccountJson: replacement } });
    expect((await readProviderApiKey(db(), env, "google-vertex", chosen.keyId!))?.displayName).toBe(
      "Prod SA"
    );
  });

  it("reports a structural problem on verify as a failed check, not a server error", async () => {
    const unsaved = await api(`${path}/verify`, "POST", {
      fields: await fields({ serviceAccountJson: "{nope" }),
    });
    expect(unsaved.status).toBe(200);
    expect(await unsaved.json()).toMatchObject({ ok: false });
  });
});

describe("amazon-bedrock API key routes", () => {
  beforeEach(cleanD1TablesWithoutProviders);

  const path = "/model-providers/amazon-bedrock/api-keys";
  const KEY = "ABSKQmVkcm9ja0FQSUtleS1zZWNyZXQ=";

  type Listed = {
    keyId: string;
    provider: {
      apiKey: {
        consoleUrl?: string;
        keys: Array<{
          id: string;
          displayName: string;
          fields: Record<string, Record<string, unknown>>;
        }>;
      };
    };
  };

  it("stores the key and region, and never returns the secret", async () => {
    const post = await api(path, "POST", { fields: { apiKey: KEY, region: "eu-west-1" } });
    expect(post.status).toBe(201);
    const text = await post.text();
    expect(text).not.toContain(KEY);
    const created = JSON.parse(text) as Listed;
    const [key] = created.provider.apiKey.keys;
    expect(key.displayName).toBe("API key");
    expect(key.fields.apiKey).toMatchObject({ kind: "secret", set: true, last4: KEY.slice(-4) });
    expect(key.fields.apiKey).not.toHaveProperty("keyId");
    expect(key.fields.region).toEqual({ kind: "value", value: "eu-west-1" });
    expect((await readProviderApiKey(db(), env, "amazon-bedrock", created.keyId))?.fields).toEqual({
      apiKey: KEY,
      region: "eu-west-1",
    });
    expect(await (await api("/model-providers", "GET")).text()).not.toContain(KEY);
  });

  it("rejects a key without a region", async () => {
    const post = await api(path, "POST", { fields: { apiKey: KEY } });
    expect(post.status).toBe(400);
    expect(await listProviderApiKeys(db(), env, "amazon-bedrock")).toEqual([]);
  });

  it("rejects a well-formed region that is not in the list", async () => {
    const post = await api(path, "POST", { fields: { apiKey: KEY, region: "xx-fake-1" } });
    expect(post.status).toBe(400);
    expect(await listProviderApiKeys(db(), env, "amazon-bedrock")).toEqual([]);
  });

  it.each([
    ["an over-long key", { apiKey: "a".repeat(5000) }],
    ["a key with a space", { apiKey: "ABSK abc" }],
    ["a key with a newline", { apiKey: "ABSKabc\ndef" }],
    ["an unsafe region", { apiKey: KEY, region: "evil.com/x" }],
    ["an uppercase region", { apiKey: KEY, region: "US-EAST-1" }],
  ])("refuses %s at save time without storing anything", async (_name, fields) => {
    const post = await api(path, "POST", { fields });
    expect(post.status).toBe(400);
    expect(await listProviderApiKeys(db(), env, "amazon-bedrock")).toEqual([]);
  });

  it("checks a PATCH as sent: a bad region is refused, a region edit keeps the secret", async () => {
    const created = await api(path, "POST", { fields: { apiKey: KEY, region: "us-east-1" } });
    const { keyId } = await created.json<{ keyId: string }>();
    expect(
      (await api(`${path}/${keyId}`, "PATCH", { fields: { region: "evil.com/x" } })).status
    ).toBe(400);
    expect(
      (await api(`${path}/${keyId}`, "PATCH", { fields: { apiKey: "has space" } })).status
    ).toBe(400);
    const patched = await api(`${path}/${keyId}`, "PATCH", { fields: { region: "us-west-2" } });
    expect(patched.status).toBe(200);
    const stored = await readProviderApiKey(db(), env, "amazon-bedrock", keyId);
    expect(stored?.fields).toEqual({ apiKey: KEY, region: "us-west-2" });
  });

  it("de-duplicates the generic name for a second key", async () => {
    await api(path, "POST", { fields: { apiKey: KEY, region: "us-east-1" } });
    await tick();
    const second = await api(path, "POST", {
      fields: { apiKey: `${KEY}2`, region: "us-east-1" },
    });
    expect((await second.json<Listed>()).provider.apiKey.keys.map((k) => k.displayName)).toEqual([
      "API key",
      "API key 2",
    ]);
  });

  it("reports a structural problem on verify as a failed check, not a server error", async () => {
    const unsaved = await api(`${path}/verify`, "POST", {
      fields: { apiKey: "has space", region: "us-east-1" },
    });
    expect(unsaved.status).toBe(200);
    expect(await unsaved.json()).toMatchObject({ ok: false });
    const badRegion = await api(`${path}/verify`, "POST", {
      fields: { apiKey: KEY, region: "evil.com/x" },
    });
    expect(badRegion.status).toBe(400);
  });
});
