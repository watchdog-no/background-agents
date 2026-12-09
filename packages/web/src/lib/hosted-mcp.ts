/**
 * The hosted MCP server's URL on this web app's own origin: `<origin>/mcp`. Null when the origin
 * is absent or cannot be parsed.
 */
export function hostedMcpUrl(origin: string | null | undefined): string | null {
  if (!origin) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  return `${url.origin}/mcp`;
}
