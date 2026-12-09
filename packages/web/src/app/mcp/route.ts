import {
  BodyReadTimeoutError,
  HOSTED_MCP_MAX_REQUEST_BODY_BYTES,
  HOSTED_MCP_REQUEST_BODY_TIMEOUT_MS,
  readBodyCapped,
} from "@open-inspect/shared/http-body";
import { MCP_AUTHORIZATION_HEADER } from "@open-inspect/shared/service-auth";
import { dispatchWebServiceRequest } from "@/lib/control-plane-service";
import { getRequestCorrelation } from "@/lib/request-context";
import { getCorrelationLogFields } from "@/lib/request-correlation";

export const dynamic = "force-dynamic";

const INTERNAL_MCP_PATH = "/internal/mcp";
const JSON_RPC_INVALID_REQUEST = -32600;
// Cloudflare Workers enforce a hard 125s request limit; cap the proxy just below it while
// covering multi-step tool calls such as import_skill_from_git.
const HOSTED_MCP_PROXY_TIMEOUT_MS = 120_000;

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "content-type",
  "last-event-id",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
  "origin",
] as const;

const RELAYED_RESPONSE_HEADERS = [
  "allow",
  "cache-control",
  "content-type",
  "mcp-session-id",
  "www-authenticate",
] as const;

function rpcError(code: number, message: string, status: number): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } }
  );
}

function buildForwardedHeaders(requestHeaders: Headers): Headers {
  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = requestHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const authorization = requestHeaders.get("authorization");
  if (authorization !== null) {
    headers.set(MCP_AUTHORIZATION_HEADER, authorization);
  }
  return headers;
}

function buildRelayedHeaders(upstreamHeaders: Headers): Headers {
  const headers = new Headers();
  for (const name of RELAYED_RESPONSE_HEADERS) {
    const value = upstreamHeaders.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-store");
  }
  return headers;
}

async function forwardMcpRequest(request: Request, method: "GET" | "POST" | "DELETE") {
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    let bytes: Uint8Array<ArrayBuffer> | null;
    try {
      bytes = await readBodyCapped(request.body, HOSTED_MCP_MAX_REQUEST_BODY_BYTES, {
        timeoutMs: HOSTED_MCP_REQUEST_BODY_TIMEOUT_MS,
      });
    } catch (cause) {
      if (cause instanceof BodyReadTimeoutError) {
        return rpcError(JSON_RPC_INVALID_REQUEST, "Request body timed out", 408);
      }
      return rpcError(JSON_RPC_INVALID_REQUEST, "Request body could not be read", 400);
    }
    if (bytes === null) {
      return rpcError(JSON_RPC_INVALID_REQUEST, "Request body too large", 413);
    }
    body = bytes;
  }

  try {
    const correlation = await getRequestCorrelation();
    const upstream = await dispatchWebServiceRequest({
      method,
      path: INTERNAL_MCP_PATH,
      headers: buildForwardedHeaders(request.headers),
      ...(body === undefined ? {} : { body }),
      traceId: correlation.traceId,
      correlationFields: getCorrelationLogFields(correlation),
      transportOptions: { redirect: "manual", cache: "no-store" },
      timeoutMs: HOSTED_MCP_PROXY_TIMEOUT_MS,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: buildRelayedHeaders(upstream.headers),
    });
  } catch {
    return Response.json(
      { error: "Service unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }
}

/**
 * The hosted MCP server at `/mcp`, served on the web app's origin and forwarded to the control
 * plane's `/internal/mcp` over the signed `service:web` channel.
 */
export function POST(request: Request): Promise<Response> {
  return forwardMcpRequest(request, "POST");
}

export function GET(request: Request): Promise<Response> {
  return forwardMcpRequest(request, "GET");
}

export function DELETE(request: Request): Promise<Response> {
  return forwardMcpRequest(request, "DELETE");
}
