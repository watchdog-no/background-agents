import { createLogger } from "../logger";

const log = createLogger("mcp:errors");

export type McpErrorCode =
  | "mcp_connection_required"
  | "mcp_reconnect_required"
  | "mcp_disconnected"
  | "mcp_execution_inactive"
  | "mcp_runtime_restart_required"
  | "mcp_context_changed"
  | "mcp_unavailable"
  | "mcp_registration_rejected"
  | "mcp_denied"
  | "mcp_unsupported"
  | "mcp_request_too_large";

export class McpError extends Error {
  constructor(
    readonly code: McpErrorCode,
    readonly status = 403
  ) {
    super(code);
  }
}

/**
 * The response body names only the code, so the failure is logged here with the code and, when
 * the caller knows it, the server id. Anything that is not an McpError reads as unavailable.
 */
export function mcpErrorResponse(error: unknown, serverId?: string): Response {
  const failure = error instanceof McpError ? error : new McpError("mcp_unavailable", 503);
  log.warn("MCP request failed", {
    event: "mcp.error_response",
    code: failure.code,
    status: failure.status,
    ...(serverId === undefined ? {} : { server_id: serverId }),
    ...(error instanceof McpError
      ? {}
      : { error_name: error instanceof Error ? error.name : typeof error }),
  });
  return Response.json(
    { error: failure.code, code: failure.code, connectionUrl: "/settings?tab=mcp-connections" },
    {
      status: failure.status,
      headers: { "Cache-Control": "no-store" },
    }
  );
}
