import { describe, expect, it } from "vitest";
import { McpServerValidationError } from "../db/mcp-servers";
import { createOAuthProfileResolver } from "./discovery";

const URL_ = "https://mcp.example.com/mcp";
const WELL_KNOWN = "/.well-known/oauth-protected-resource";

/** Serves `metadata` at the path-inserted well-known URL; everything else is a 404. */
function resolverFor(metadata: unknown, requested: string[] = []) {
  return createOAuthProfileResolver(async (request) => {
    const url = new URL(request.url);
    requested.push(`${url.pathname}${url.search}`);
    if (url.pathname !== `${WELL_KNOWN}/mcp`) return new Response("not found", { status: 404 });
    return Response.json(metadata);
  });
}

async function rejection(promise: Promise<unknown>): Promise<McpServerValidationError> {
  const error = await promise.then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(error).toBeInstanceOf(McpServerValidationError);
  return error as McpServerValidationError;
}

describe("createOAuthProfileResolver", () => {
  it("pins the advertised issuer and the server URL as the resource", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com"],
    });
    await expect(resolve(URL_, null)).resolves.toEqual({
      issuer: "https://auth.example.com",
      resource: URL_,
    });
  });

  it("keeps the advertised spelling of the issuer, including a trailing slash", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com/"],
    });
    await expect(resolve(URL_, null)).resolves.toMatchObject({
      issuer: "https://auth.example.com/",
    });
  });

  it("probes the path-inserted URL, then the origin root", async () => {
    const requested: string[] = [];
    const resolve = createOAuthProfileResolver(async (request) => {
      const url = new URL(request.url);
      requested.push(url.pathname);
      if (url.pathname !== WELL_KNOWN) return new Response("not found", { status: 404 });
      return Response.json({ resource: URL_, authorization_servers: ["https://auth.example.com"] });
    });
    await resolve(URL_, null);
    expect(requested).toEqual([`${WELL_KNOWN}/mcp`, WELL_KNOWN]);
  });

  it("accepts a server URL that differs from the advertised resource only by normalization", async () => {
    const resolve = createOAuthProfileResolver(async () =>
      Response.json({
        resource: "https://mcp.example.com",
        authorization_servers: ["https://auth.example.com"],
      })
    );
    await expect(resolve("https://MCP.example.com/", null)).resolves.toEqual({
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com",
    });
  });

  it("pins the first usable authorization server when several are listed", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: [
        "http://insecure.example.com",
        "https://one.example.com",
        "https://two.example.com",
      ],
    });
    await expect(resolve(URL_, null)).resolves.toMatchObject({ issuer: "https://one.example.com" });
  });

  it("lets an explicit profile choose another advertised authorization server", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["https://one.example.com", "https://two.example.com"],
    });
    await expect(
      resolve(URL_, { issuer: "https://two.example.com", resource: URL_ })
    ).resolves.toEqual({ issuer: "https://two.example.com", resource: URL_ });
  });

  it("matches an explicit issuer with or without the root slash and pins the advertised form", async () => {
    const withSlash = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com/"],
    });
    await expect(
      withSlash(URL_, { issuer: "https://auth.example.com", resource: URL_ })
    ).resolves.toMatchObject({ issuer: "https://auth.example.com/" });
    const bare = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com"],
    });
    await expect(
      bare(URL_, { issuer: "https://auth.example.com/", resource: URL_ })
    ).resolves.toMatchObject({ issuer: "https://auth.example.com" });
  });

  it("treats a bare-origin server URL and resource as the same endpoint", async () => {
    const resolve = createOAuthProfileResolver(async () =>
      Response.json({
        resource: "https://mcp.example.com/",
        authorization_servers: ["https://auth.example.com"],
      })
    );
    await expect(
      resolve("https://mcp.example.com", {
        issuer: "https://auth.example.com",
        resource: "https://mcp.example.com",
      })
    ).resolves.toEqual({
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/",
    });
  });

  it("rejects an explicit issuer the server does not advertise", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com/"],
    });
    const error = await rejection(
      resolve(URL_, { issuer: "https://other.example.com", resource: URL_ })
    );
    expect(error.message).toContain("https://auth.example.com/");
  });

  it("rejects an explicit resource other than the advertised one", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["https://auth.example.com"],
    });
    const error = await rejection(
      resolve(URL_, { issuer: "https://auth.example.com", resource: `${URL_}/` })
    );
    expect(error.message).toContain(`OAuth resource must be ${URL_}`);
  });

  it("rejects metadata that names a different resource", async () => {
    const resolve = resolverFor({
      resource: "https://mcp.example.com/other",
      authorization_servers: ["https://auth.example.com"],
    });
    const error = await rejection(resolve(URL_, null));
    expect(error.message).toContain("https://mcp.example.com/other");
  });

  it("rejects a server that publishes no metadata", async () => {
    const resolve = createOAuthProfileResolver(async () => new Response("nope", { status: 404 }));
    const error = await rejection(resolve(URL_, null));
    expect(error.message).toContain("does not publish OAuth protected-resource metadata");
  });

  it("rejects an unreachable server without naming the transport failure", async () => {
    const resolve = createOAuthProfileResolver(async () => {
      throw new TypeError("network down");
    });
    const error = await rejection(resolve(URL_, null));
    expect(error.message).toContain("Could not read the OAuth protected-resource metadata");
  });

  it.each([
    ["is not JSON", new Response("<html>", { status: 200 })],
    ["lacks authorization servers", Response.json({ resource: URL_ })],
  ])("rejects metadata that %s", async (_name, response) => {
    const resolve = createOAuthProfileResolver(async () => response.clone());
    await rejection(resolve(URL_, null));
  });

  it("rejects metadata whose authorization servers are all unusable", async () => {
    const resolve = resolverFor({
      resource: URL_,
      authorization_servers: ["http://auth.example.com"],
    });
    const error = await rejection(resolve(URL_, null));
    expect(error.message).toContain("no authorization server");
  });

  it("rejects a server URL that is not a public HTTPS endpoint, without probing it", async () => {
    const requested: string[] = [];
    const resolve = resolverFor({}, requested);
    const error = await rejection(resolve("http://mcp.example.com/mcp", null));
    expect(error.message).toBe("Managed MCP requires public HTTPS endpoints");
    expect(requested).toEqual([]);
  });

  describe("re-saving a pinned server", () => {
    const two = {
      resource: URL_,
      authorization_servers: ["https://one.example.com", "https://two.example.com"],
    };

    it("keeps a saved issuer the server still advertises, even if it is not the first", async () => {
      const current = { issuer: "https://two.example.com", resource: URL_ };
      await expect(resolverFor(two)(URL_, null, current)).resolves.toEqual(current);
    });

    it("moves the pin when the saved issuer is no longer advertised", async () => {
      const current = { issuer: "https://gone.example.com", resource: URL_ };
      await expect(resolverFor(two)(URL_, null, current)).resolves.toEqual({
        issuer: "https://one.example.com",
        resource: URL_,
      });
    });

    it("lets an explicit issuer replace the saved one", async () => {
      const current = { issuer: "https://two.example.com", resource: URL_ };
      await expect(
        resolverFor(two)(URL_, { issuer: "https://one.example.com", resource: URL_ }, current)
      ).resolves.toEqual({ issuer: "https://one.example.com", resource: URL_ });
    });

    it("keeps the saved spelling when the metadata only respells the same endpoints", async () => {
      const current = { issuer: "https://auth.example.com", resource: "https://mcp.example.com" };
      const resolve = createOAuthProfileResolver(async () =>
        Response.json({
          resource: "https://mcp.example.com/",
          authorization_servers: ["https://auth.example.com/"],
        })
      );
      await expect(resolve("https://mcp.example.com", null, current)).resolves.toEqual(current);
    });

    it("takes the new resource when the URL, and so the resource, changes", async () => {
      const current = {
        issuer: "https://auth.example.com",
        resource: "https://old.example.com/mcp",
      };
      const resolve = resolverFor({
        resource: URL_,
        authorization_servers: ["https://auth.example.com"],
      });
      await expect(resolve(URL_, null, current)).resolves.toEqual({
        issuer: "https://auth.example.com",
        resource: URL_,
      });
    });
  });
});
