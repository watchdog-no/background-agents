import { describe, expect, it, vi } from "vitest";
import type { McpServerMetadata } from "@open-inspect/shared/types/integrations";
import type { McpConnectionStore } from "../db/mcp-connections";
import { McpOAuthService } from "./oauth";

const ORIGIN = "https://api.example.com";
const RESOURCE = `${ORIGIN}/v4/mcp`;
const ROOT_PATH = "/.well-known/oauth-protected-resource";
const REDIRECT = "https://app.example.com/callback";

const server = {
  id: "srv",
  url: RESOURCE,
  enabled: true,
  authMode: "user_oauth",
  managedRouting: true,
  authRevision: 1,
  oauth: { issuer: ORIGIN, resource: RESOURCE },
} as unknown as McpServerMetadata;

function setup(
  protectedPaths: Record<string, number | undefined>,
  authorizationServers: string[] = [ORIGIN],
  advertisedResource: string = RESOURCE
) {
  const requested: string[] = [];
  const store = {
    getClient: async () => null,
    saveClient: async () => {},
  } as unknown as McpConnectionStore;
  const fetcher = async (request: Request) => {
    const url = new URL(request.url);
    requested.push(`${url.pathname}${url.search}`);
    if (url.pathname.startsWith(ROOT_PATH)) {
      const status = protectedPaths[url.pathname];
      if (status === undefined) return new Response("not found", { status: 404 });
      if (status !== 200) return new Response("error", { status });
      return Response.json({
        resource: `${advertisedResource}${url.search}`,
        authorization_servers: authorizationServers,
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/token`,
        registration_endpoint: `${ORIGIN}/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      return Response.json({
        client_id: "client",
        token_endpoint_auth_method: "none",
        redirect_uris: [REDIRECT],
      });
    }
    return new Response("unexpected", { status: 500 });
  };
  return { service: new McpOAuthService(store, fetcher), requested };
}

describe("McpOAuthService protected resource discovery", () => {
  it("uses the path-inserted well-known URL when present", async () => {
    const { service, requested } = setup({ [`${ROOT_PATH}/v4/mcp`]: 200 });
    await service.client(server, REDIRECT);
    expect(requested).toContain(`${ROOT_PATH}/v4/mcp`);
    expect(requested).not.toContain(ROOT_PATH);
  });

  it("falls back to the origin-root well-known URL", async () => {
    const { service, requested } = setup({ [ROOT_PATH]: 200 });
    await expect(service.client(server, REDIRECT)).resolves.toMatchObject({ client_id: "client" });
    expect(requested.slice(0, 2)).toEqual([`${ROOT_PATH}/v4/mcp`, ROOT_PATH]);
  });

  it("keeps the resource query on both probes", async () => {
    const { service, requested } = setup({ [ROOT_PATH]: 200 });
    const scoped = {
      ...server,
      url: `${RESOURCE}?connection=abc`,
      oauth: { issuer: ORIGIN, resource: `${RESOURCE}?connection=abc` },
    } as unknown as McpServerMetadata;
    await expect(service.client(scoped, REDIRECT)).resolves.toMatchObject({ client_id: "client" });
    expect(requested.slice(0, 2)).toEqual([
      `${ROOT_PATH}/v4/mcp?connection=abc`,
      `${ROOT_PATH}?connection=abc`,
    ]);
  });

  it("fails when neither location publishes metadata", async () => {
    const { service } = setup({});
    await expect(service.client(server, REDIRECT)).rejects.toMatchObject({
      code: "mcp_reconnect_required",
    });
  });

  it("still rejects root metadata naming a different resource", async () => {
    const { service } = setup({ [ROOT_PATH]: 200 });
    const other = {
      ...server,
      url: `${ORIGIN}/other`,
      oauth: { issuer: ORIGIN, resource: `${ORIGIN}/other` },
    } as unknown as McpServerMetadata;
    await expect(service.client(other, REDIRECT)).rejects.toMatchObject({ code: "mcp_denied" });
  });

  it("fails closed when the metadata stops advertising the pinned issuer", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const other = "https://other-issuer.example.com";
    const { service } = setup({ [`${ROOT_PATH}/v4/mcp`]: 200 }, [other]);
    await expect(service.client(server, REDIRECT)).rejects.toMatchObject({ code: "mcp_denied" });
    expect(JSON.parse(String(warn.mock.calls.at(-1)![0]))).toMatchObject({
      event: "mcp_oauth.protected_resource_mismatch",
      server_id: "srv",
      pinned_issuer: `${ORIGIN}/`,
      advertised_authorization_servers: [`${other}/`],
    });
    warn.mockRestore();
  });

  it("never logs a URL query, which can carry a secret", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const scoped = `${RESOURCE}?connection=secret-value`;
    const { service } = setup(
      { [`${ROOT_PATH}/v4/mcp`]: 200 },
      ["https://other-issuer.example.com/?token=secret-value"],
      RESOURCE
    );
    const pinned = {
      ...server,
      url: scoped,
      oauth: { issuer: `${ORIGIN}/?token=secret-value`, resource: scoped },
    } as unknown as McpServerMetadata;
    await expect(service.client(pinned, REDIRECT)).rejects.toMatchObject({ code: "mcp_denied" });
    const logged = String(warn.mock.calls.at(-1)![0]);
    expect(logged).toContain("mcp_oauth.protected_resource_mismatch");
    expect(logged).not.toContain("secret-value");
    warn.mockRestore();
  });

  it("treats an issuer with and without the root slash as the same endpoint", async () => {
    // The authorization-server document says `ORIGIN`; the protected resource lists it with a slash.
    const { service } = setup({ [`${ROOT_PATH}/v4/mcp`]: 200 }, [`${ORIGIN}/`]);
    await expect(service.client(server, REDIRECT)).resolves.toMatchObject({ client_id: "client" });
    const slashed = {
      ...server,
      oauth: { issuer: `${ORIGIN}/`, resource: RESOURCE },
    } as unknown as McpServerMetadata;
    const bare = setup({ [`${ROOT_PATH}/v4/mcp`]: 200 }, [ORIGIN]);
    await expect(bare.service.client(slashed, REDIRECT)).resolves.toMatchObject({
      issuer: `${ORIGIN}/`,
    });
  });

  it("treats a bare-origin resource and its root-path form as the same resource", async () => {
    const bareServer = {
      ...server,
      url: ORIGIN,
      oauth: { issuer: ORIGIN, resource: ORIGIN },
    } as unknown as McpServerMetadata;
    const { service } = setup({ [ROOT_PATH]: 200 }, [ORIGIN], `${ORIGIN}/`);
    await expect(service.client(bareServer, REDIRECT)).resolves.toMatchObject({
      client_id: "client",
    });
  });

  it("does not treat a trailing slash on a non-root path as the same resource", async () => {
    const { service } = setup({ [`${ROOT_PATH}/v4/mcp`]: 200 }, [ORIGIN], `${RESOURCE}/`);
    await expect(service.client(server, REDIRECT)).rejects.toMatchObject({ code: "mcp_denied" });
  });
});
