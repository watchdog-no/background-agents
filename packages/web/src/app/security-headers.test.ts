import { expect, it } from "vitest";
import nextConfig from "../../next.config";

it("sends the site-wide security headers before any page-specific rule", async () => {
  const rules = (await nextConfig.headers?.()) ?? [];
  expect(rules[0]?.headers).toEqual([
    { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ]);
});
