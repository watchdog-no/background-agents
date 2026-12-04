import { z } from "zod";
import { hashToken, generateId } from "../auth/crypto";
import type { McpConnectionStore } from "../db/mcp-connections";
import {
  type McpOAuthClient,
  type McpCredential,
  type McpGrantBinding,
} from "../db/mcp-connections";
import type { McpServerMetadata } from "@open-inspect/shared/types/integrations";
import { mcpDestination, mcpDestinationInRegistrableDomain, sameUrl } from "./destination";
import { McpError } from "./errors";
import { createLogger } from "../logger";

const log = createLogger("mcp:oauth");

/**
 * An MCP server URL can carry a secret in its query, and the metadata a server advertises is not
 * ours to log in full, so log only where the URL points.
 */
function loggable(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid URL)";
  }
}

export const MCP_CREDENTIAL_TIMEOUT_MS = 20_000;
export const MCP_REFRESH_STALE_MS = 60_000;
export const MCP_TOKEN_HEADROOM_MS = 30_000;
export const MCP_OAUTH_TRANSACTION_TTL_MS = 10 * 60_000;
export type McpFetch = (request: Request) => Promise<Response>;
/** RFC 9728 protected-resource metadata, as far as this service uses it. */
export const protectedResourceSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()),
});
const metadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string(),
  code_challenge_methods_supported: z.array(z.string()),
});
const tokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string(),
  expires_in: z.number().positive().finite().optional(),
});

/** The upstream OAuth request a failure belongs to, so a log line says which one failed. */
export type McpOAuthStep =
  | "protected_resource_metadata"
  | "authorization_server_metadata"
  | "client_registration"
  | "token_request";

/** Text from a server is logged without control characters, so it cannot forge a log line. */
function printable(text: string): string {
  return [...text].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c)).join("");
}

/** Registration errors (RFC 7591) that mean the server refused this client, not that it is down. */
const REGISTRATION_REJECTIONS = new Set(["invalid_redirect_uri", "invalid_client_metadata"]);

/**
 * The OAuth error a failed response names (RFC 6749 `error`, RFC 7591 for registration), so a log
 * line says why the server refused. The code must look like one and the description is cut short;
 * anything else in the body is dropped.
 */
async function oauthErrorDetail(
  response: Response
): Promise<{ error?: string; description?: string }> {
  try {
    const body: unknown = JSON.parse((await response.text()).slice(0, 4096));
    if (typeof body !== "object" || body === null) return {};
    const { error, error_description: description } = body as Record<string, unknown>;
    return {
      ...(typeof error === "string" && /^[a-z_]{1,64}$/.test(error) ? { error } : {}),
      ...(typeof description === "string"
        ? { description: printable(description).slice(0, 200) }
        : {}),
    };
  } catch {
    return {};
  }
}

async function boundedJson(response: Response, step: McpOAuthStep, url: string): Promise<unknown> {
  if (!response.ok) {
    const { error, description } = await oauthErrorDetail(response);
    log.warn("MCP OAuth request failed", {
      event: "mcp_oauth.upstream_failed",
      step,
      upstream_status: response.status,
      upstream_endpoint: loggable(url),
      ...(error ? { upstream_error: error } : {}),
      ...(description ? { upstream_error_description: description } : {}),
    });
    // A server that refuses to register this client (for example, a redirect URI it does not
    // allow) is a restriction on its side. Say so, rather than reporting it as unavailable.
    if (step === "client_registration" && error && REGISTRATION_REJECTIONS.has(error)) {
      throw new McpError("mcp_registration_rejected", 502);
    }
    throw new McpError("mcp_reconnect_required");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new McpError("mcp_unavailable", 503);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 64 * 1024) throw new McpError("mcp_unsupported");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}
async function oauthRequest(
  fetcher: McpFetch,
  step: McpOAuthStep,
  url: string,
  init: RequestInit = {}
): Promise<unknown> {
  mcpDestination(url);
  return boundedJson(
    await fetcher(
      new Request(url, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(MCP_CREDENTIAL_TIMEOUT_MS),
      })
    ),
    step,
    url
  );
}
/**
 * RFC 9728 discovery by probing: the path-inserted well-known URL first, then the origin-root URL
 * for servers that only publish metadata there. Preserve queries that identify scoped resources.
 * A probe that returns a non-success response falls through to the next candidate; timeouts,
 * oversized bodies and other failures do not.
 */
export async function protectedResourceMetadata(
  fetcher: McpFetch,
  resource: URL
): Promise<unknown> {
  const base = `${resource.origin}/.well-known/oauth-protected-resource`;
  const candidates =
    resource.pathname === "/"
      ? [`${base}${resource.search}`]
      : [`${base}${resource.pathname}${resource.search}`, `${base}${resource.search}`];
  for (const [index, url] of candidates.entries()) {
    try {
      return await oauthRequest(fetcher, "protected_resource_metadata", url);
    } catch (error) {
      const retryable = error instanceof McpError && error.code === "mcp_reconnect_required";
      if (!retryable || index === candidates.length - 1) throw error;
    }
  }
  throw new McpError("mcp_unavailable", 503);
}
async function exchange(
  fetcher: McpFetch,
  endpoint: string,
  form: URLSearchParams
): Promise<McpCredential> {
  const data = tokenSchema.parse(
    await oauthRequest(fetcher, "token_request", endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    })
  );
  if (data.token_type.toLowerCase() !== "bearer") throw new McpError("mcp_unsupported");
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: data.expires_in === undefined ? null : Date.now() + data.expires_in * 1000,
  };
}

/** Only this module sees upstream OAuth tokens; routes return navigation/status, never grants. */
export class McpOAuthService {
  constructor(
    private readonly store: McpConnectionStore,
    private readonly fetcher: McpFetch = (request) => fetch(request)
  ) {}

  private assertProfile(profile: { issuer: string; resource: string; token_endpoint: string }) {
    const issuer = mcpDestination(profile.issuer);
    mcpDestination(profile.resource);
    mcpDestination(profile.token_endpoint, issuer.origin);
  }

  async client(server: McpServerMetadata, redirectUri: string): Promise<McpOAuthClient> {
    if (
      !server.enabled ||
      server.authMode !== "user_oauth" ||
      !server.oauth ||
      !server.managedRouting
    )
      throw new McpError("mcp_denied");
    const resource = mcpDestination(server.oauth.resource);
    const target = mcpDestination(server.url!);
    const issuer = mcpDestination(server.oauth.issuer);
    if (resource.href !== target.href) throw new McpError("mcp_unsupported");
    const current = await this.store.getClient(server.id);
    if (
      current &&
      current.auth_revision === server.authRevision &&
      current.redirect_uri === redirectUri
    ) {
      this.assertProfile(current);
      mcpDestinationInRegistrableDomain(current.authorization_endpoint, issuer);
      return current;
    }
    const protectedMetadata = await protectedResourceMetadata(this.fetcher, resource);
    const protectedProfile = protectedResourceSchema.parse(protectedMetadata);
    if (
      !sameUrl(protectedProfile.resource, server.oauth.resource) ||
      !protectedProfile.authorization_servers.some((advertised) =>
        sameUrl(advertised, server.oauth!.issuer)
      )
    ) {
      log.warn("MCP server metadata no longer matches its stored OAuth profile", {
        event: "mcp_oauth.protected_resource_mismatch",
        server_id: server.id,
        pinned_issuer: loggable(server.oauth.issuer),
        pinned_resource: loggable(server.oauth.resource),
        advertised_resource: loggable(protectedProfile.resource),
        advertised_authorization_servers: protectedProfile.authorization_servers.map(loggable),
      });
      throw new McpError("mcp_denied");
    }
    const metadata = metadataSchema.parse(
      await oauthRequest(
        this.fetcher,
        "authorization_server_metadata",
        `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname === "/" ? "" : issuer.pathname}`
      )
    );
    if (
      !sameUrl(metadata.issuer, server.oauth.issuer) ||
      !metadata.code_challenge_methods_supported.includes("S256")
    ) {
      log.warn("MCP authorization server metadata does not match the stored OAuth profile", {
        event: "mcp_oauth.authorization_server_mismatch",
        server_id: server.id,
        pinned_issuer: loggable(server.oauth.issuer),
        advertised_issuer: loggable(metadata.issuer),
        supports_s256: metadata.code_challenge_methods_supported.includes("S256"),
      });
      throw new McpError("mcp_denied");
    }
    // The browser-only authorization endpoint may live elsewhere on the issuer's registrable domain;
    // endpoints the control plane calls directly stay pinned to the issuer's exact origin.
    mcpDestinationInRegistrableDomain(metadata.authorization_endpoint, issuer);
    for (const endpoint of [metadata.token_endpoint, metadata.registration_endpoint])
      mcpDestination(endpoint, issuer.origin);
    const registration = z
      .object({
        client_id: z.string().min(1),
        token_endpoint_auth_method: z.literal("none"),
        redirect_uris: z.array(z.string()),
      })
      .parse(
        await oauthRequest(this.fetcher, "client_registration", metadata.registration_endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Open Inspect",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        })
      );
    if (registration.redirect_uris.length !== 1 || registration.redirect_uris[0] !== redirectUri)
      throw new McpError("mcp_denied");
    const client = {
      server_id: server.id,
      auth_revision: server.authRevision!,
      issuer: server.oauth.issuer,
      resource: server.oauth.resource,
      client_id: registration.client_id,
      redirect_uri: redirectUri,
      authorization_endpoint: metadata.authorization_endpoint,
      token_endpoint: metadata.token_endpoint,
    };
    await this.store.saveClient(client);
    return client;
  }
  async start(
    ownerId: string,
    browserSessionId: string,
    server: McpServerMetadata,
    redirectUri: string
  ): Promise<string> {
    const client = await this.client(server, redirectUri).catch((error: unknown) => {
      // Nothing here reads the user's connection, so a rejected discovery or registration request
      // is the MCP server's OAuth endpoint failing, not a grant that needs reconnecting.
      if (error instanceof McpError && error.code === "mcp_reconnect_required") {
        throw new McpError("mcp_unavailable", 502);
      }
      throw error;
    });
    this.assertProfile(client);
    const state = generateId(32),
      verifier = generateId(32);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    await this.store.begin(
      ownerId,
      browserSessionId,
      client,
      await hashToken(state),
      verifier,
      Date.now() + MCP_OAUTH_TRANSACTION_TTL_MS
    );
    const url = new URL(client.authorization_endpoint);
    for (const [key, value] of Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: client.redirect_uri,
      resource: client.resource,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    }))
      url.searchParams.set(key, value);
    return url.toString();
  }
  async callback(
    ownerId: string,
    browserSessionId: string,
    input: { state: string; code: string; iss?: string }
  ): Promise<void> {
    const claimed = await this.store.claimTransaction(
      await hashToken(input.state),
      ownerId,
      browserSessionId,
      crypto.randomUUID(),
      Date.now()
    );
    const { connection, transaction, verifier } = claimed;
    try {
      this.assertProfile(connection);
      if (input.iss !== undefined && !sameUrl(input.iss, connection.issuer))
        throw new McpError("mcp_denied");
      const credential = await exchange(
        this.fetcher,
        connection.token_endpoint,
        new URLSearchParams({
          grant_type: "authorization_code",
          client_id: connection.client_id,
          redirect_uri: transaction.redirect_uri,
          resource: connection.resource,
          code: input.code,
          code_verifier: verifier,
        })
      );
      await this.store.settle(transaction, connection, credential);
    } catch (error) {
      await this.store.failTransaction(transaction).catch(() => {});
      throw error instanceof McpError ? error : new McpError("mcp_reconnect_required");
    }
  }
  async credential(binding: McpGrantBinding): Promise<string> {
    const deadline = Date.now() + MCP_CREDENTIAL_TIMEOUT_MS;
    for (;;) {
      const row = await this.store.require(binding);
      this.assertProfile(row);
      if (row.exchange_owner) {
        if (
          row.exchange_started_at === null ||
          Date.now() - row.exchange_started_at >= MCP_REFRESH_STALE_MS
        ) {
          await this.store.fenceRefresh(row, row.exchange_owner);
          throw new McpError("mcp_reconnect_required");
        }
        if (Date.now() >= deadline) throw new McpError("mcp_unavailable", 503);
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      let credential: McpCredential;
      try {
        credential = await this.store.decrypt(row);
      } catch {
        throw new McpError("mcp_reconnect_required");
      }
      if (
        credential.expiresAt === null ||
        credential.expiresAt > Date.now() + MCP_TOKEN_HEADROOM_MS
      )
        return credential.accessToken;
      const claim = crypto.randomUUID();
      if (!(await this.store.claimRefresh(row, claim, Date.now()))) continue;
      try {
        if (!credential.refreshToken) throw new McpError("mcp_reconnect_required");
        const rotated = await exchange(
          this.fetcher,
          row.token_endpoint,
          new URLSearchParams({
            grant_type: "refresh_token",
            client_id: row.client_id,
            resource: row.resource,
            refresh_token: credential.refreshToken,
          })
        );
        rotated.refreshToken ??= credential.refreshToken;
        if (!(await this.store.publishRefresh(row, claim, rotated)))
          throw new McpError("mcp_context_changed", 409);
        return rotated.accessToken;
      } catch (error) {
        await this.store.fenceRefresh(row, claim).catch(() => {});
        throw error instanceof McpError ? error : new McpError("mcp_reconnect_required");
      }
    }
  }
}
