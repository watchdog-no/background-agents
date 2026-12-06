/**
 * Google service-account authentication for Workers: a self-signed JWT (RS256 through Web Crypto)
 * exchanged for an OAuth access token at Google's token endpoint.
 *
 * The token URL is fixed. A user-supplied key file names its own `token_uri`, but that field is
 * never read: honoring it would let a pasted key make the control plane POST a signed assertion
 * to any host.
 */

import { sha256Hex } from "@open-inspect/shared/service-auth";
import { base64UrlEncode } from "./encoding";

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const GOOGLE_JWT_BEARER_GRANT = "urn:ietf:params:oauth:grant-type:jwt-bearer";

/** Lifetime requested for the assertion; Google allows at most one hour. */
export const SERVICE_ACCOUNT_ASSERTION_LIFETIME_MS = 60 * 60 * 1000;
/** Backdating of `iat`, tolerating clock skew between this isolate and Google. */
const ASSERTION_CLOCK_SKEW_MS = 60 * 1000;
/** Cache an access token for this long at most, whatever lifetime Google reports. */
export const SERVICE_ACCOUNT_TOKEN_CACHE_MAX_AGE_MS = 50 * 60 * 1000;
/** A cached token with less than this left is replaced. */
export const SERVICE_ACCOUNT_TOKEN_MIN_REMAINING_MS = 5 * 60 * 1000;
export const SERVICE_ACCOUNT_TOKEN_CACHE_MAX_ENTRIES = 64;
export const GOOGLE_TOKEN_REQUEST_TIMEOUT_MS = 10_000;
/** A real key file is about 2.4 KB; anything much larger is not one. */
export const SERVICE_ACCOUNT_JSON_MAX_CHARS = 16_384;

export interface ServiceAccountKey {
  clientEmail: string;
  privateKey: string;
  privateKeyId?: string;
  /** The JSON's own `project_id`, unvalidated. */
  projectId?: string;
}

export type ServiceAccountParseResult =
  { ok: true; key: ServiceAccountKey } | { ok: false; error: string };

/**
 * Structural check of a service-account key file. Accepts only `type: "service_account"` with a
 * client email and a PKCS#8 PEM private key. Workload-identity (`external_account`) files are
 * rejected: the control plane cannot exchange them, so they could be neither verified nor used for
 * classification. Never echoes any part of the input in the error.
 */
export function parseServiceAccountJson(text: string): ServiceAccountParseResult {
  if (text.length > SERVICE_ACCOUNT_JSON_MAX_CHARS) {
    return { ok: false, error: "The service account JSON is too large" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "The service account JSON is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, error: "The service account JSON must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (record.type === "external_account") {
    return {
      ok: false,
      error:
        "External account (workload identity) credentials are not supported here; use a service account key, or the keyless option",
    };
  }
  if (record.type !== "service_account") {
    return { ok: false, error: 'The service account JSON must have type "service_account"' };
  }
  const { client_email: clientEmail, private_key: privateKey, private_key_id: keyId } = record;
  if (typeof clientEmail !== "string" || !/^[^\s@]+@[^\s@]+$/.test(clientEmail)) {
    return { ok: false, error: "The service account JSON has no valid client_email" };
  }
  if (typeof privateKey !== "string" || privateKey.includes("BEGIN RSA PRIVATE KEY")) {
    return { ok: false, error: "The service account JSON has no PKCS#8 private_key" };
  }
  if (
    !/-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----/.test(privateKey) ||
    !isRsaPkcs8Der(privateKey)
  ) {
    return { ok: false, error: "The service account JSON has no PKCS#8 private_key" };
  }
  return {
    ok: true,
    key: {
      clientEmail,
      privateKey,
      ...(typeof keyId === "string" && keyId ? { privateKeyId: keyId } : {}),
      ...(typeof record.project_id === "string" ? { projectId: record.project_id } : {}),
    },
  };
}

/** DER encoding of the rsaEncryption OID (1.2.840.113549.1.1.1), content bytes only. */
const RSA_ENCRYPTION_OID = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01];

/** Read one DER TLV at `offset`; null when it is truncated or uses an unsupported length form. */
function readDer(
  bytes: Uint8Array,
  offset: number
): { tag: number; start: number; end: number } | null {
  if (offset + 2 > bytes.length) return null;
  const tag = bytes[offset];
  let length = bytes[offset + 1];
  let start = offset + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count < 1 || count > 3 || start + count > bytes.length) return null;
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + bytes[start + i];
    start += count;
  }
  const end = start + length;
  return end <= bytes.length ? { tag, start, end } : null;
}

/**
 * Minimal synchronous structural check that the PEM body is a PKCS#8 RSA PrivateKeyInfo:
 * SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, ... }, OCTET STRING }. It does not prove the
 * key imports; signing still reports `key_unusable` for that.
 */
function isRsaPkcs8Der(pem: string): boolean {
  let der: Uint8Array;
  try {
    der = pemToDer(pem);
  } catch {
    return false;
  }
  const outer = readDer(der, 0);
  if (!outer || outer.tag !== 0x30 || outer.end !== der.length) return false;
  const version = readDer(der, outer.start);
  if (!version || version.tag !== 0x02 || version.end - version.start !== 1) return false;
  if (der[version.start] !== 0) return false;
  const algorithm = readDer(der, version.end);
  if (!algorithm || algorithm.tag !== 0x30) return false;
  const oid = readDer(der, algorithm.start);
  if (!oid || oid.tag !== 0x06 || oid.end > algorithm.end) return false;
  if (
    oid.end - oid.start !== RSA_ENCRYPTION_OID.length ||
    !RSA_ENCRYPTION_OID.every((byte, i) => der[oid.start + i] === byte)
  ) {
    return false;
  }
  const octets = readDer(der, algorithm.end);
  return octets !== null && octets.tag === 0x04 && octets.end === outer.end;
}

export type GoogleTokenFailureKind =
  | "rejected" // the key was refused (invalid_grant, invalid_client, 401, 403): fix the credential
  | "key_unusable" // the private key could not be imported or used to sign
  | "timeout"
  | "network"
  | "http_status"
  | "malformed_response";

/** Fixed-text failure of a token exchange; the response body is never copied into the message. */
export class GoogleTokenError extends Error {
  constructor(
    message: string,
    readonly kind: GoogleTokenFailureKind,
    readonly upstreamStatus?: number
  ) {
    super(message);
    this.name = "GoogleTokenError";
  }
}

function pemToDer(pem: string): Uint8Array {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\\n/g, "")
    .replace(/\s/g, "");
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function signAssertion(key: ServiceAccountKey, nowMs: number): Promise<string> {
  const header = {
    alg: "RS256",
    typ: "JWT",
    ...(key.privateKeyId ? { kid: key.privateKeyId } : {}),
  };
  const issuedAt = Math.floor((nowMs - ASSERTION_CLOCK_SKEW_MS) / 1000);
  const claims = {
    iss: key.clientEmail,
    scope: GOOGLE_CLOUD_PLATFORM_SCOPE,
    aud: GOOGLE_OAUTH_TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + Math.floor(SERVICE_ACCOUNT_ASSERTION_LIFETIME_MS / 1000),
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(claims))}`;
  let signature: ArrayBuffer;
  try {
    const cryptoKey = await crypto.subtle.importKey(
      "pkcs8",
      pemToDer(key.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
    signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      cryptoKey,
      new TextEncoder().encode(signingInput)
    );
  } catch {
    throw new GoogleTokenError("The service account private key could not be used", "key_unusable");
  }
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

function isTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

interface CachedToken {
  accessToken: string;
  /** Epoch ms the entry stops being used. */
  usableUntil: number;
}

const tokenCache = new Map<string, CachedToken>();
const inFlight = new Map<string, Promise<string>>();

/** Drop every cached token; for tests. */
export function clearServiceAccountTokenCache(): void {
  tokenCache.clear();
  inFlight.clear();
}

export interface ServiceAccountTokenOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Mint a new token even when a cached one is still usable (after the provider rejected it). */
  forceRefresh?: boolean;
  /** Cap for the token exchange; defaults to GOOGLE_TOKEN_REQUEST_TIMEOUT_MS. */
  timeoutMs?: number;
}

async function exchange(
  key: ServiceAccountKey,
  fetchImpl: typeof fetch,
  nowMs: number,
  timeoutMs: number
): Promise<CachedToken> {
  const assertion = await signAssertion(key, nowMs);
  let response: Response;
  try {
    response = await fetchImpl(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: GOOGLE_JWT_BEARER_GRANT, assertion }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw isTimeout(e)
      ? new GoogleTokenError("Google's token endpoint did not answer in time", "timeout")
      : new GoogleTokenError("Could not reach Google's token endpoint", "network");
  }
  if (!response.ok) {
    // `invalid_grant` (revoked or wrong key, clock skew) arrives as 400; only that error code is
    // read, to tell a bad credential from an outage. Nothing else of the body is kept.
    let oauthError: string | undefined;
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string") oauthError = body.error;
    } catch {
      // Body unreadable: classify by status alone.
    }
    const rejected =
      response.status === 401 ||
      response.status === 403 ||
      (response.status === 400 &&
        (oauthError === "invalid_grant" ||
          oauthError === "invalid_client" ||
          oauthError === "unauthorized_client"));
    throw new GoogleTokenError(
      rejected
        ? `Google rejected the service account (HTTP ${response.status})`
        : `Google's token endpoint returned HTTP ${response.status}`,
      rejected ? "rejected" : "http_status",
      response.status
    );
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch (e) {
    throw isTimeout(e)
      ? new GoogleTokenError("Google's token endpoint did not answer in time", "timeout")
      : new GoogleTokenError(
          "Google's token endpoint returned a non-JSON body",
          "malformed_response"
        );
  }
  if (typeof json !== "object" || json === null) {
    throw new GoogleTokenError(
      "Google's token response is not a JSON object",
      "malformed_response"
    );
  }
  const body = json as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new GoogleTokenError("Google's token response has no access token", "malformed_response");
  }
  const reportedMs = typeof body.expires_in === "number" ? body.expires_in * 1000 : 0;
  const lifetimeMs = Math.min(
    reportedMs || SERVICE_ACCOUNT_TOKEN_CACHE_MAX_AGE_MS,
    SERVICE_ACCOUNT_TOKEN_CACHE_MAX_AGE_MS
  );
  return {
    accessToken: body.access_token,
    usableUntil: nowMs + lifetimeMs - SERVICE_ACCOUNT_TOKEN_MIN_REMAINING_MS,
  };
}

/**
 * An access token for the service account, from the isolate-local cache when one is usable.
 * Concurrent callers for the same key share one exchange. The cache is keyed by the account email
 * and a hash of the private key, so a rotated key never reuses the old key's token.
 */
export async function getServiceAccountAccessToken(
  key: ServiceAccountKey,
  options: ServiceAccountTokenOptions = {}
): Promise<string> {
  const now = options.now ?? Date.now;
  const cacheKey = `${key.clientEmail}:${await sha256Hex(key.privateKey)}`;
  if (!options.forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.usableUntil > now()) return cached.accessToken;
    const pending = inFlight.get(cacheKey);
    if (pending) return pending;
  }
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const request = exchange(
    key,
    fetchImpl,
    now(),
    options.timeoutMs ?? GOOGLE_TOKEN_REQUEST_TIMEOUT_MS
  )
    .then((token) => {
      if (tokenCache.size >= SERVICE_ACCOUNT_TOKEN_CACHE_MAX_ENTRIES) {
        const oldest = tokenCache.keys().next().value;
        if (oldest !== undefined) tokenCache.delete(oldest);
      }
      tokenCache.delete(cacheKey);
      tokenCache.set(cacheKey, token);
      return token.accessToken;
    })
    .finally(() => {
      if (inFlight.get(cacheKey) === request) inFlight.delete(cacheKey);
    });
  inFlight.set(cacheKey, request);
  return request;
}
