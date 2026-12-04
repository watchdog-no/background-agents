import { afterEach, describe, expect, it, vi } from "vitest";
import { McpError, mcpErrorResponse } from "./errors";

function logged(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  return JSON.parse(String(spy.mock.calls.at(-1)![0]));
}

describe("mcpErrorResponse", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs a warning with the code and server id, and still returns the code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = mcpErrorResponse(new McpError("mcp_denied"), "server-1");
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: "mcp_denied",
      code: "mcp_denied",
    });
    expect(logged(warn)).toMatchObject({
      level: "warn",
      event: "mcp.error_response",
      code: "mcp_denied",
      status: 403,
      server_id: "server-1",
    });
  });

  it("keeps the status of an upstream failure and still sends a body", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = mcpErrorResponse(new McpError("mcp_unavailable", 502), "server-1");
    expect(response.status).toBe(502);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    await expect(response.json()).resolves.toMatchObject({ code: "mcp_unavailable" });
  });

  it("logs an unexpected error as unavailable, naming only its type", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = mcpErrorResponse(new TypeError("secret detail"));
    expect(response.status).toBe(503);
    const entry = logged(warn);
    expect(entry).toMatchObject({ code: "mcp_unavailable", error_name: "TypeError" });
    expect(entry).not.toHaveProperty("server_id");
    expect(JSON.stringify(entry)).not.toContain("secret detail");
  });
});
