import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GOOGLE_OAUTH_TOKEN_URL,
  GoogleTokenError,
  SERVICE_ACCOUNT_TOKEN_CACHE_MAX_AGE_MS,
  SERVICE_ACCOUNT_TOKEN_MIN_REMAINING_MS,
  clearServiceAccountTokenCache,
  getServiceAccountAccessToken,
  parseServiceAccountJson,
  type ServiceAccountKey,
} from "./google-service-account";

function toPem(der: ArrayBuffer): string {
  const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

let privateKeyPem: string;
let publicKey: CryptoKey;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
  privateKeyPem = toPem((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  publicKey = pair.publicKey;
});

beforeEach(() => clearServiceAccountTokenCache());

function privateKeyPemTruncated(): string {
  const body = privateKeyPem.replace(/-----[A-Z ]+-----/g, "").replace(/\s/g, "");
  return `-----BEGIN PRIVATE KEY-----\n${body.slice(0, 200)}\n-----END PRIVATE KEY-----\n`;
}

function key(overrides: Partial<ServiceAccountKey> = {}): ServiceAccountKey {
  return {
    clientEmail: "svc@proj.iam.gserviceaccount.com",
    privateKey: privateKeyPem,
    ...overrides,
  };
}

function serviceAccountJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "service_account",
    project_id: "proj",
    private_key_id: "kid-1",
    private_key: privateKeyPem,
    client_email: "svc@proj.iam.gserviceaccount.com",
    token_uri: "https://evil.example/token",
    ...overrides,
  });
}

function tokenResponse(token = "ya29.token", expiresIn = 3600) {
  return new Response(JSON.stringify({ access_token: token, expires_in: expiresIn }), {
    status: 200,
  });
}

function decodeSegment(segment: string): Record<string, unknown> {
  const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(padded));
}

describe("parseServiceAccountJson", () => {
  it("accepts a service account key and reads the fields it needs", () => {
    const parsed = parseServiceAccountJson(serviceAccountJson());
    expect(parsed).toEqual({
      ok: true,
      key: {
        clientEmail: "svc@proj.iam.gserviceaccount.com",
        privateKey: privateKeyPem,
        privateKeyId: "kid-1",
        projectId: "proj",
      },
    });
  });

  it.each([
    ["not json", "{nope", "not valid JSON"],
    ["an array", "[]", "JSON object"],
    ["a workload identity file", JSON.stringify({ type: "external_account" }), "not supported"],
    ["another type", JSON.stringify({ type: "authorized_user" }), 'type "service_account"'],
    ["no email", serviceAccountJson({ client_email: "nope" }), "client_email"],
    ["no key", serviceAccountJson({ private_key: undefined }), "private_key"],
    [
      "a PKCS#1 key",
      serviceAccountJson({
        private_key: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----",
      }),
      "PKCS#8",
    ],
  ])("rejects %s", (_name, text, message) => {
    const parsed = parseServiceAccountJson(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain(message);
  });

  it.each([
    ["a garbage body", "-----BEGIN PRIVATE KEY-----\n%%%\n-----END PRIVATE KEY-----\n"],
    [
      "valid base64 that is not DER",
      `-----BEGIN PRIVATE KEY-----\n${btoa("hello world")}\n-----END PRIVATE KEY-----\n`,
    ],
    ["a truncated key", () => privateKeyPemTruncated()],
  ])("rejects a private_key with %s", (_name, pem) => {
    const privateKey = typeof pem === "function" ? pem() : pem;
    const parsed = parseServiceAccountJson(serviceAccountJson({ private_key: privateKey }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("PKCS#8");
  });

  it("rejects an oversized document and never echoes its content", () => {
    const parsed = parseServiceAccountJson(`{"secret":"${"x".repeat(20_000)}"}`);
    expect(parsed).toEqual({ ok: false, error: "The service account JSON is too large" });
    const bad = parseServiceAccountJson('{"private_key":"SUPER-SECRET"');
    expect(JSON.stringify(bad)).not.toContain("SUPER-SECRET");
  });
});

describe("getServiceAccountAccessToken", () => {
  it("posts a signed RS256 assertion to the fixed token URL", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      tokenResponse()
    );
    const now = Date.UTC(2026, 0, 1);
    const token = await getServiceAccountAccessToken(key({ privateKeyId: "kid-1" }), {
      fetchImpl,
      now: () => now,
    });
    expect(token).toBe("ya29.token");
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(GOOGLE_OAUTH_TOKEN_URL);
    expect(init?.method).toBe("POST");
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [header, claims, signature] = form.get("assertion")!.split(".");
    expect(decodeSegment(header)).toEqual({ alg: "RS256", typ: "JWT", kid: "kid-1" });
    const decoded = decodeSegment(claims);
    expect(decoded).toMatchObject({
      iss: "svc@proj.iam.gserviceaccount.com",
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: GOOGLE_OAUTH_TOKEN_URL,
    });
    expect((decoded.exp as number) - (decoded.iat as number)).toBe(3600);
    expect(decoded.iat).toBeLessThanOrEqual(Math.floor(now / 1000));

    const sig = Uint8Array.from(atob(signature.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0)
    );
    await expect(
      crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        sig,
        new TextEncoder().encode(`${header}.${claims}`)
      )
    ).resolves.toBe(true);
  });

  it("never uses the token_uri of the key file", async () => {
    const parsed = parseServiceAccountJson(serviceAccountJson());
    if (!parsed.ok) throw new Error("fixture");
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL) => tokenResponse());
    await getServiceAccountAccessToken(parsed.key, { fetchImpl });
    expect(fetchImpl.mock.calls[0][0]).toBe(GOOGLE_OAUTH_TOKEN_URL);
    expect(JSON.stringify(parsed.key)).not.toContain("evil.example");
  });

  it("caches the token until shortly before expiry", async () => {
    const fetchImpl = vi.fn(async () => tokenResponse());
    let now = 1_000_000;
    const options = { fetchImpl, now: () => now };
    await getServiceAccountAccessToken(key(), options);
    await getServiceAccountAccessToken(key(), options);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += SERVICE_ACCOUNT_TOKEN_CACHE_MAX_AGE_MS - SERVICE_ACCOUNT_TOKEN_MIN_REMAINING_MS + 1;
    await getServiceAccountAccessToken(key(), options);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("caps the cache lifetime below the reported expiry and honours a shorter one", async () => {
    const fetchImpl = vi.fn(async () => tokenResponse("short", 600));
    let now = 0;
    const options = { fetchImpl, now: () => now };
    await getServiceAccountAccessToken(key(), options);
    now = 600_000 - SERVICE_ACCOUNT_TOKEN_MIN_REMAINING_MS + 1;
    await getServiceAccountAccessToken(key(), options);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("shares one exchange between concurrent callers and refreshes on demand", async () => {
    const fetchImpl = vi.fn(async () => tokenResponse());
    const options = { fetchImpl };
    await Promise.all([
      getServiceAccountAccessToken(key(), options),
      getServiceAccountAccessToken(key(), options),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await getServiceAccountAccessToken(key(), { fetchImpl, forceRefresh: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not share a token between different accounts", async () => {
    const fetchImpl = vi.fn(async () => tokenResponse());
    await getServiceAccountAccessToken(key(), { fetchImpl });
    await getServiceAccountAccessToken(key({ clientEmail: "other@proj.iam.gserviceaccount.com" }), {
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    [400, { error: "invalid_grant" }, "rejected"],
    [401, {}, "rejected"],
    [403, {}, "rejected"],
    [400, { error: "invalid_request" }, "http_status"],
    [503, {}, "http_status"],
  ])("classifies HTTP %i %j as %s without echoing the body", async (status, body, kind) => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...body, error_description: "SECRET-DETAIL" }), { status })
    );
    const failure = await getServiceAccountAccessToken(key(), { fetchImpl }).catch((e) => e);
    expect(failure).toBeInstanceOf(GoogleTokenError);
    expect(failure).toMatchObject({ kind, upstreamStatus: status });
    expect(failure.message).not.toContain("SECRET-DETAIL");
  });

  it("does not cache a failure", async () => {
    const fetchImpl = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(tokenResponse());
    await expect(getServiceAccountAccessToken(key(), { fetchImpl })).rejects.toBeInstanceOf(
      GoogleTokenError
    );
    await expect(getServiceAccountAccessToken(key(), { fetchImpl })).resolves.toBe("ya29.token");
  });

  it("maps network failures, timeouts, bad bodies and unusable keys", async () => {
    const network = await getServiceAccountAccessToken(key(), {
      fetchImpl: async () => {
        throw new TypeError("offline");
      },
    }).catch((e) => e);
    expect(network).toMatchObject({ kind: "network" });
    const timeout = await getServiceAccountAccessToken(key(), {
      fetchImpl: async () => {
        throw new DOMException("t", "TimeoutError");
      },
    }).catch((e) => e);
    expect(timeout).toMatchObject({ kind: "timeout" });
    const malformed = await getServiceAccountAccessToken(key(), {
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
    }).catch((e) => e);
    expect(malformed).toMatchObject({ kind: "malformed_response" });
    for (const body of ["null", "[]", '"x"', "7"]) {
      clearServiceAccountTokenCache();
      const nonObject = await getServiceAccountAccessToken(key(), {
        fetchImpl: async () => new Response(body, { status: 200 }),
      }).catch((e) => e);
      expect(nonObject).toBeInstanceOf(GoogleTokenError);
      expect(nonObject).toMatchObject({ kind: "malformed_response" });
    }
    clearServiceAccountTokenCache();
    const unusable = await getServiceAccountAccessToken(
      key({ privateKey: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----" }),
      { fetchImpl: vi.fn() }
    ).catch((e) => e);
    expect(unusable).toMatchObject({ kind: "key_unusable" });
  });
});
