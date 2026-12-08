import path from "path";
import type { NextConfig } from "next";

const monorepoRoot = path.join(__dirname, "../..");

const nextConfig: NextConfig = {
  agentRules: false,
  output: "standalone",
  // Both must match the monorepo root for Turbopack to resolve workspace packages
  outputFileTracingRoot: monorepoRoot,
  turbopack: {
    root: monorepoRoot,
  },
  // Don't advertise the framework in an X-Powered-By header.
  poweredByHeader: false,
  // A path gets the headers of every rule it matches, and for the same key a later rule's
  // value wins, so the site-wide rule comes first and the page-specific rules after it
  // can tighten it.
  async headers() {
    return [
      {
        // No other site may frame the app's pages, which would let it trick a click onto
        // an action (clickjacking). The diagram renderer is excluded because the app frames
        // it itself.
        source: "/:path((?!mermaid-renderer\\.html$).*)",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // Clipboard is left alone: the terminal iframe is delegated clipboard access.
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
      {
        source: "/mermaid-renderer.html",
        // Also isolate direct navigation, not just embeds with the sandbox attribute.
        // The generated document supplies its stricter hash-based resource policy.
        headers: [{ key: "Content-Security-Policy", value: "sandbox allow-scripts" }],
      },
      {
        // The OAuth consent page grants an app access as the signed-in user, so no other page may
        // frame it and trick a click onto Allow. Its URL carries the app's request, which no
        // destination needs as a referrer.
        source: "/oauth/authorize",
        headers: [
          { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "private, no-store" },
        ],
      },
    ];
  },
};

export default nextConfig;
