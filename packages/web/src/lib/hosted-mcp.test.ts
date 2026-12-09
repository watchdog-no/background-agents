import { describe, expect, it } from "vitest";
import { hostedMcpUrl } from "./hosted-mcp";

describe("hostedMcpUrl", () => {
  it("is the web app's own origin at /mcp", () => {
    expect(hostedMcpUrl("https://app.example.com")).toBe("https://app.example.com/mcp");
    expect(hostedMcpUrl("https://app.example.com/settings")).toBe("https://app.example.com/mcp");
    expect(hostedMcpUrl("http://localhost:3000")).toBe("http://localhost:3000/mcp");
  });

  it("is null when the origin is missing or cannot be parsed", () => {
    expect(hostedMcpUrl(null)).toBeNull();
    expect(hostedMcpUrl(undefined)).toBeNull();
    expect(hostedMcpUrl("not a url")).toBeNull();
  });
});
