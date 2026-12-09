import {
  forwardToControlPlane,
  OAUTH_RESPONSE_HEADERS,
  relayOAuthResponse,
} from "@/lib/oauth-server";

export const dynamic = "force-dynamic";

/**
 * RFC 9728 protected resource metadata for `/mcp` on this origin. The control plane builds it
 * from the API policy, and answers 404 while MCP clients or sign-in are unavailable.
 */
export async function GET(): Promise<Response> {
  try {
    return await relayOAuthResponse(
      await forwardToControlPlane("GET", "/internal/oauth/protected-resource-metadata")
    );
  } catch {
    return Response.json(
      { error: "temporarily_unavailable" },
      { status: 503, headers: OAUTH_RESPONSE_HEADERS }
    );
  }
}
