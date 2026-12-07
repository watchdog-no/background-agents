import { beforeEach, describe, expect, it, vi } from "vitest";
import { VALID_MODELS } from "@open-inspect/shared/models";
import {
  createApiKeyValidators,
  validateProviderApiKey,
  validateProviderFieldsStructure,
} from "./provider-api-key-validators";
import { clearServiceAccountTokenCache } from "./google-service-account";
import { VERTEX_VALIDATION_MODEL } from "./google-vertex";
import { fakeServiceAccountJson } from "./google-service-account.test-support";

beforeEach(() => clearServiceAccountTokenCache());

const TOKEN_URL = "https://oauth2.googleapis.com/token";

function respond(
  handlers: Record<string, (init?: RequestInit) => Response | Promise<Response>>
): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const handler = Object.entries(handlers).find(([prefix]) => url.startsWith(prefix))?.[1];
    if (!handler) throw new Error(`unexpected fetch ${url}`);
    return handler(init);
  }) as unknown as typeof fetch;
}

const ok = () => new Response(JSON.stringify({ access_token: "ya29", expires_in: 3600 }));

async function fields(overrides: Record<string, unknown> = {}) {
  return {
    serviceAccountJson: await fakeServiceAccountJson(),
    project: "demo-project",
    location: "global",
    ...overrides,
  } as Record<string, string>;
}

describe("google-vertex validateApiKey", () => {
  it("validates against a shipped Gemini model", () => {
    expect(VALID_MODELS).toContain(`google-vertex/${VERTEX_VALIDATION_MODEL}`);
  });

  it("exchanges a token, then counts tokens on the global host", async () => {
    const fetchImpl = respond({
      [TOKEN_URL]: ok,
      "https://aiplatform.googleapis.com/": () => new Response("{}", { status: 200 }),
    });
    const result = await createApiKeyValidators(fetchImpl)["google-vertex"]!(await fields());
    expect(result).toEqual({ ok: true });
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[1][0]).toBe(
      `https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models/${VERTEX_VALIDATION_MODEL}:countTokens`
    );
    expect(calls[1][1].headers.authorization).toBe("Bearer ya29");
  });

  it("always exchanges a fresh token, never verifying from the cache", async () => {
    const fetchImpl = respond({
      [TOKEN_URL]: ok,
      "https://aiplatform.googleapis.com/": () => new Response("{}"),
    });
    const validate = createApiKeyValidators(fetchImpl)["google-vertex"]!;
    const input = await fields();
    await validate(input);
    await validate(input);
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.filter(([url]) => String(url) === TOKEN_URL)).toHaveLength(2);
  });

  it("uses the regional host for a regional location", async () => {
    const fetchImpl = respond({
      [TOKEN_URL]: ok,
      "https://europe-west4-aiplatform.googleapis.com/": () => new Response("{}"),
    });
    const result = await createApiKeyValidators(fetchImpl)["google-vertex"]!(
      await fields({ location: "europe-west4" })
    );
    expect(result).toEqual({ ok: true });
  });

  it("reports a rejected key without calling Vertex", async () => {
    const fetchImpl = respond({
      [TOKEN_URL]: () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
    });
    const result = await createApiKeyValidators(fetchImpl)["google-vertex"]!(await fields());
    expect(result).toEqual({ ok: false, error: "Google rejected this service account key" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reports missing permissions on 403 and other statuses as unverified", async () => {
    const forbidden = respond({
      [TOKEN_URL]: ok,
      "https://aiplatform.googleapis.com/": () => new Response("{}", { status: 403 }),
    });
    const denied = await createApiKeyValidators(forbidden)["google-vertex"]!(await fields());
    expect(denied).toMatchObject({ ok: false });
    expect(denied.ok === false && denied.error).toContain("Vertex AI User role");
    clearServiceAccountTokenCache();
    const down = respond({
      [TOKEN_URL]: ok,
      "https://aiplatform.googleapis.com/": () => new Response("{}", { status: 503 }),
    });
    expect(await createApiKeyValidators(down)["google-vertex"]!(await fields())).toEqual({
      ok: false,
      error: "Vertex AI returned HTTP 503 while verifying",
    });
  });

  it("reports an unreachable provider", async () => {
    const fetchImpl = (async () => {
      throw new TypeError("offline");
    }) as typeof fetch;
    const result = await createApiKeyValidators(fetchImpl)["google-vertex"]!(await fields());
    expect(result).toEqual({
      ok: false,
      error: "Could not reach Google to verify the service account",
    });
  });

  it("rejects structurally invalid input before any request", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const validate = createApiKeyValidators(fetchImpl)["google-vertex"]!;
    expect(await validate({ project: "demo-project" })).toMatchObject({ ok: false });
    expect(await validate(await fields({ serviceAccountJson: "{}" }))).toMatchObject({ ok: false });
    expect(await validate(await fields({ project: "" }))).toMatchObject({ ok: false });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("is reached through validateProviderApiKey and leaves unregistered providers accepted", async () => {
    expect(await validateProviderApiKey("deepseek", {})).toEqual({ ok: true });
  });
});

describe("validateProviderFieldsStructure", () => {
  it("checks the Vertex service account and config fields", async () => {
    expect(validateProviderFieldsStructure("google-vertex", await fields())).toBeNull();
    expect(
      validateProviderFieldsStructure("google-vertex", { serviceAccountJson: "nope" })
    ).toContain("not valid JSON");
    expect(
      validateProviderFieldsStructure("google-vertex", {
        serviceAccountJson: JSON.stringify({ type: "external_account" }),
      })
    ).toContain("not supported");
  });

  it("checks only the fields given, so a partial update is judged as sent", () => {
    expect(validateProviderFieldsStructure("google-vertex", { location: "us-east5" })).toBeNull();
    expect(validateProviderFieldsStructure("google-vertex", { labels: { team: "a" } })).toBeNull();
    expect(validateProviderFieldsStructure("google-vertex", { project: "Bad Project" })).toContain(
      "Project ID"
    );
  });

  it("refuses a location that could alter the request host", () => {
    for (const location of ["evil.com/x", "us-central1.evil.com", "a b", "-x", "US"]) {
      expect(validateProviderFieldsStructure("google-vertex", { location })).toContain("Location");
    }
    expect(validateProviderFieldsStructure("google-vertex", { location: "" })).toBeNull();
  });

  it("is a no-op for providers without a hook", () => {
    expect(validateProviderFieldsStructure("anthropic", { ANTHROPIC_API_KEY: "x" })).toBeNull();
  });
});

describe("amazon-bedrock validateApiKey", () => {
  const KEY = "ABSKabc123";
  const validate = (fetchImpl: typeof fetch, fields: Record<string, string> = { apiKey: KEY }) =>
    createApiKeyValidators(fetchImpl)["amazon-bedrock"]!(fields);
  const calls = (fetchImpl: typeof fetch) =>
    (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls;

  it("lists foundation models on the key's regional host with the bearer token", async () => {
    const fetchImpl = respond({
      "https://bedrock.eu-west-1.amazonaws.com/foundation-models": () =>
        new Response("{}", { status: 200 }),
    });
    expect(await validate(fetchImpl, { apiKey: KEY, region: "eu-west-1" })).toEqual({ ok: true });
    expect(calls(fetchImpl)[0][0]).toBe(
      "https://bedrock.eu-west-1.amazonaws.com/foundation-models"
    );
    expect(calls(fetchImpl)[0][1].headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("defaults the region and makes a fresh request every time", async () => {
    const fetchImpl = respond({
      "https://bedrock.us-east-1.amazonaws.com/": () => new Response("{}", { status: 200 }),
    });
    await validate(fetchImpl);
    await validate(fetchImpl);
    expect(calls(fetchImpl)).toHaveLength(2);
  });

  it.each([401, 403])("reports HTTP %i as rejected, never echoing the body", async (status) => {
    const fetchImpl = respond({
      "https://bedrock.": () => new Response(`bad ${KEY}`, { status }),
    });
    const result = await validate(fetchImpl);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(result)).toContain("rejected");
  });

  it("reports other statuses and network failures as could-not-verify", async () => {
    const server = respond({ "https://bedrock.": () => new Response("", { status: 503 }) });
    expect(await validate(server)).toEqual({
      ok: false,
      error: "Amazon Bedrock returned HTTP 503 while verifying",
    });
    const down = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await validate(down)).toMatchObject({
      ok: false,
      error: expect.stringContaining("Could not reach"),
    });
  });

  it("treats a 403 AccessDeniedException as could-not-verify, not rejected", async () => {
    for (const response of [
      () =>
        new Response("{}", {
          status: 403,
          headers: { "x-amzn-ErrorType": "AccessDeniedException:" },
        }),
      () =>
        new Response(
          JSON.stringify({
            message: "User is not authorized to perform: bedrock:ListFoundationModels",
          }),
          { status: 403 }
        ),
    ]) {
      const result = await validate(respond({ "https://bedrock.": response }));
      expect(result).toMatchObject({
        ok: false,
        error: expect.stringContaining("Could not verify"),
      });
      expect(JSON.stringify(result)).toContain("ListFoundationModels");
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
  });

  it("rejects a non-ASCII key at save time, offline", () => {
    expect(validateProviderFieldsStructure("amazon-bedrock", { apiKey: "ABSK\u200bx" })).toMatch(
      /plain ASCII/
    );
  });

  it("never fetches for a missing key or an unsafe region", async () => {
    const fetchImpl = respond({});
    expect(await validate(fetchImpl, {})).toMatchObject({ ok: false });
    expect(await validate(fetchImpl, { apiKey: KEY, region: "evil.com/x" })).toMatchObject({
      ok: false,
    });
    expect(calls(fetchImpl)).toHaveLength(0);
  });

  it("checks fields structurally at save time", () => {
    expect(validateProviderFieldsStructure("amazon-bedrock", { apiKey: KEY })).toBeNull();
    expect(validateProviderFieldsStructure("amazon-bedrock", { apiKey: "has space" })).toMatch(
      /spaces/
    );
    expect(
      validateProviderFieldsStructure("amazon-bedrock", { apiKey: KEY, region: "x/y" })
    ).toMatch(/Region/);
  });
});
