/**
 * The client address the hosting platform vouches for, or null where it vouches for none. Each
 * platform sets its own header and overwrites a client's copy of it; a header from another
 * platform is the client's own and could say anything, so only the platform's is read.
 * Elsewhere, X-Forwarded-For is read only when TRUST_X_FORWARDED_FOR is "true".
 */
export function trustedClientIp(request: Request): string | null {
  if (process.env.VERCEL === "1") {
    return request.headers.get("X-Vercel-Forwarded-For");
  }
  // Cloudflare Workers mark their requests with `cf`.
  if ("cf" in request) {
    return request.headers.get("CF-Connecting-IP");
  }
  // A self-hosted deployment opts in when its own reverse proxy overwrites X-Forwarded-For.
  return process.env.TRUST_X_FORWARDED_FOR === "true"
    ? request.headers.get("X-Forwarded-For")
    : null;
}
