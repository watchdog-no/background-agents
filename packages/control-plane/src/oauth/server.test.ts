import { describe, expect, it } from "vitest";
import {
  authorizationServerMetadata,
  availableOAuthEndpoints,
  bearerChallenge,
  mcpOAuthEndpoints,
  oauthEndpoints,
  protectedResourceMetadata,
  readOnlyScopes,
} from "./server";

const OPEN = {
  enabled: true,
  mcpEnabled: true,
  oauthEnabled: true,
  maxLifetimeDays: null,
  allowedPermissions: null,
};
const ENV = { WEB_APP_URL: "https://app.example" };

describe("OAuth endpoints", () => {
  it("makes the web app both the issuer and the /mcp protected resource", () => {
    expect(oauthEndpoints(ENV)).toEqual({
      issuer: "https://app.example",
      resource: "https://app.example/mcp",
      resourceMetadataUrl: "https://app.example/.well-known/oauth-protected-resource/mcp",
    });
  });

  it.each([
    ["without the web app's URL", {}],
    ["with a web app URL that is not an origin", { WEB_APP_URL: "https://app.example/x" }],
    ["with an insecure web app URL", { WEB_APP_URL: "http://app.example" }],
    ["with a malformed web app URL", { WEB_APP_URL: "not a url" }],
  ])("is unavailable %s", (_label, env) => {
    expect(oauthEndpoints(env)).toBeNull();
  });

  it("allows plain HTTP only for a web app on a loopback host", () => {
    for (const webApp of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
      expect(oauthEndpoints({ WEB_APP_URL: webApp })?.resource).toBe(`${webApp}/mcp`);
    }
  });

  it("is unavailable while tokens are off, or both OAuth sign-in and MCP clients are", () => {
    expect(availableOAuthEndpoints(ENV, OPEN)).not.toBeNull();
    expect(availableOAuthEndpoints(ENV, { ...OPEN, enabled: false })).toBeNull();
    // An app may sign in to use the API without MCP.
    expect(availableOAuthEndpoints(ENV, { ...OPEN, mcpEnabled: false })).not.toBeNull();
    // MCP clients sign in with OAuth, so it stays on while they are allowed.
    expect(availableOAuthEndpoints(ENV, { ...OPEN, oauthEnabled: false })).not.toBeNull();
    expect(
      availableOAuthEndpoints(ENV, { ...OPEN, mcpEnabled: false, oauthEnabled: false })
    ).toBeNull();
  });

  it("is published by the MCP server only while it serves requests", () => {
    expect(mcpOAuthEndpoints(ENV, OPEN)).not.toBeNull();
    expect(mcpOAuthEndpoints(ENV, { ...OPEN, mcpEnabled: false })).toBeNull();
  });
});

describe("OAuth metadata", () => {
  const endpoints = oauthEndpoints(ENV)!;

  it("advertises the code flow with PKCE and client metadata documents, without refresh", () => {
    const metadata = authorizationServerMetadata(endpoints, OPEN);
    expect(metadata).toMatchObject({
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    expect(metadata.scopes_supported).not.toContain("offline_access");
    expect(metadata.scopes_supported).not.toContain("workspace.members.manage");
  });

  it("asks first for reads only, within the policy's ceiling", () => {
    // The reads the MCP tools use, not every read a token could hold.
    expect(readOnlyScopes(OPEN)).toEqual([
      "analytics.read",
      "automations.read",
      "sessions.read",
      "skills.read",
    ]);
    expect(
      protectedResourceMetadata(endpoints, {
        ...OPEN,
        allowedPermissions: ["sessions.read", "sessions.create"],
      }).scopes_supported
    ).toEqual(["sessions.read"]);
  });
});

describe("bearerChallenge", () => {
  it("points at the resource metadata and names scopes while sign-in is available", () => {
    expect(
      bearerChallenge(oauthEndpoints(ENV), {
        error: "insufficient_scope",
        scope: ["sessions.read", "sessions.collaborate"],
      })
    ).toBe(
      'Bearer realm="open-inspect", error="insufficient_scope", ' +
        'resource_metadata="https://app.example/.well-known/oauth-protected-resource/mcp", ' +
        'scope="sessions.read sessions.collaborate"'
    );
  });

  it("is a plain challenge without sign-in", () => {
    expect(bearerChallenge(null, { scope: ["sessions.read"] })).toBe('Bearer realm="open-inspect"');
  });
});
