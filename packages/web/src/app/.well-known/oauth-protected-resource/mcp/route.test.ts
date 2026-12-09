import { afterEach, expect, it, vi } from "vitest";

import type * as OAuthServer from "@/lib/oauth-server";

const forward = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("@/lib/oauth-server", async (importOriginal) => ({
  ...(await importOriginal<typeof OAuthServer>()),
  forwardToControlPlane: forward,
}));

import { GET } from "./route";

afterEach(() => vi.resetAllMocks());

it("publishes the control plane's protected resource metadata, readable cross-origin", async () => {
  forward.mockResolvedValue(
    Response.json({
      resource: "https://app.example/mcp",
      authorization_servers: ["https://app.example"],
    })
  );
  const response = await GET();
  expect(forward).toHaveBeenCalledWith("GET", "/internal/oauth/protected-resource-metadata");
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  await expect(response.json()).resolves.toEqual({
    resource: "https://app.example/mcp",
    authorization_servers: ["https://app.example"],
  });
});

it("is absent while the control plane says sign-in or MCP is unavailable", async () => {
  forward.mockResolvedValue(
    Response.json({ error: "OAuth sign-in is not available" }, { status: 404 })
  );
  expect((await GET()).status).toBe(404);
});

it("returns 503 when forwarding to the control plane fails", async () => {
  forward.mockRejectedValue(new Error("network down"));
  const response = await GET();
  expect(response.status).toBe(503);
  expect(response.headers.get("access-control-allow-origin")).toBe("*");
  await expect(response.json()).resolves.toEqual({ error: "temporarily_unavailable" });
});
