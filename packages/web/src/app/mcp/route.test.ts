import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOSTED_MCP_MAX_REQUEST_BODY_BYTES,
  HOSTED_MCP_REQUEST_BODY_TIMEOUT_MS,
} from "@open-inspect/shared/http-body";
import { MCP_AUTHORIZATION_HEADER } from "@open-inspect/shared/service-auth";

const mocks = vi.hoisted(() => ({
  dispatchWebServiceRequest: vi.fn(),
  getRequestCorrelation: vi.fn().mockResolvedValue({
    traceId: "trace-1",
    requestId: "req-1",
  }),
}));

vi.mock("@/lib/control-plane-service", () => ({
  dispatchWebServiceRequest: mocks.dispatchWebServiceRequest,
}));

vi.mock("@/lib/request-context", () => ({
  getRequestCorrelation: mocks.getRequestCorrelation,
}));

import { DELETE, GET, POST } from "./route";

afterEach(() => {
  vi.clearAllMocks();
});

describe("/mcp route", () => {
  it("forwards POST requests to /internal/mcp with Authorization moved to MCP_AUTHORIZATION_HEADER", async () => {
    mocks.dispatchWebServiceRequest.mockResolvedValue(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      })
    );

    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    const response = await POST(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer oi_pat_secret",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Origin: "https://app.example",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "get_session",
          Cookie: "session=should-not-forward",
        },
        body: payload,
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { ok: true },
    });

    expect(mocks.dispatchWebServiceRequest).toHaveBeenCalledTimes(1);
    const call = mocks.dispatchWebServiceRequest.mock.calls[0]![0];
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/internal/mcp");
    expect(call.timeoutMs).toBe(120_000);
    expect(new TextDecoder().decode(call.body)).toBe(payload);

    const forwardedHeaders = call.headers as Headers;
    expect(forwardedHeaders.get("authorization")).toBeNull();
    expect(forwardedHeaders.get(MCP_AUTHORIZATION_HEADER)).toBe("Bearer oi_pat_secret");
    expect(forwardedHeaders.get("origin")).toBe("https://app.example");
    expect(forwardedHeaders.get("accept")).toBe("application/json, text/event-stream");
    expect(forwardedHeaders.get("mcp-protocol-version")).toBe("2026-07-28");
    expect(forwardedHeaders.get("mcp-method")).toBe("tools/call");
    expect(forwardedHeaders.get("mcp-name")).toBe("get_session");
    expect(forwardedHeaders.get("cookie")).toBeNull();
  });

  it("relays WWW-Authenticate on 401 and 403 challenges", async () => {
    const challenge =
      'Bearer realm="open-inspect", resource_metadata="https://app.example/.well-known/oauth-protected-resource/mcp", scope="sessions.read"';
    mocks.dispatchWebServiceRequest.mockResolvedValue(
      Response.json(
        { error: "A personal access token is required" },
        { status: 401, headers: { "WWW-Authenticate": challenge } }
      )
    );

    const response = await POST(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(challenge);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects oversized POST bodies before forwarding", async () => {
    const response = await POST(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "x".repeat(HOSTED_MCP_MAX_REQUEST_BODY_BYTES + 1),
      })
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request body too large" },
    });
    expect(mocks.dispatchWebServiceRequest).not.toHaveBeenCalled();
  });

  it("forwards GET and DELETE and relays Allow on 405", async () => {
    for (const [handler, method] of [
      [GET, "GET"],
      [DELETE, "DELETE"],
    ] as const) {
      mocks.dispatchWebServiceRequest.mockResolvedValueOnce(
        new Response(null, { status: 405, headers: { Allow: "POST" } })
      );
      const response = await handler(
        new Request("https://app.example/mcp", {
          method,
          headers: { Authorization: "Bearer oi_pat_secret" },
        })
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(mocks.dispatchWebServiceRequest).toHaveBeenLastCalledWith(
        expect.objectContaining({ method, path: "/internal/mcp" })
      );
    }
  });

  it("returns 408 and cancels the body stream if the POST body read times out", async () => {
    vi.useFakeTimers();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0"'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const pending = POST(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit)
    );
    await vi.advanceTimersByTimeAsync(HOSTED_MCP_REQUEST_BODY_TIMEOUT_MS);
    const response = await pending;
    vi.useRealTimers();

    expect(cancelled).toBe(true);
    expect(response.status).toBe(408);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32600, message: "Request body timed out" },
    });
    expect(mocks.dispatchWebServiceRequest).not.toHaveBeenCalled();
  });

  it("returns 503 when dispatching to the control plane fails", async () => {
    mocks.dispatchWebServiceRequest.mockRejectedValue(new Error("unreachable"));
    const response = await POST(
      new Request("https://app.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
