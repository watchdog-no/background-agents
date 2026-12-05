import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch: vi.fn() }));

import { controlPlaneUserFetch } from "@/lib/control-plane";
import { POST } from "./route";

function post(query = "") {
  return POST(
    new NextRequest(`http://localhost/api/admin/model-providers/migrate-secrets${query}`, {
      method: "POST",
      headers: { Cookie: "openinspect.session_token=value" },
    }),
    { params: Promise.resolve(undefined) }
  );
}

describe("migrate provider secrets BFF route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(controlPlaneUserFetch).mockImplementation(async () => Response.json({ ok: true }));
  });

  it("posts to the control plane without a query by default", async () => {
    const response = await post();
    expect(response.status).toBe(200);
    expect(controlPlaneUserFetch).toHaveBeenCalledWith(
      "/admin/model-providers/migrate-secrets",
      expect.objectContaining({ method: "POST" }),
      expect.anything()
    );
  });

  it("relays the report unchanged, including legacy OAuth subscriptions", async () => {
    const report = {
      dryRun: true,
      migrated: [],
      skipped: [],
      conflicts: [],
      deleted: [{ scope: { kind: "global" }, key: "XAI_OAUTH_REFRESH_TOKEN" }],
      leftovers: [{ scope: { kind: "repo", id: "acme/web" }, key: "XAI_OAUTH_REFRESH_TOKEN" }],
      subscriptions: [{ provider: "xai", outcome: "migrated" }],
    };
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(Response.json(report));
    const response = await post("?dryRun=true");
    expect(await response.json()).toEqual(report);
  });

  it("forwards dryRun and drops other query parameters", async () => {
    await post("?dryRun=true&other=1");
    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][0]).toBe(
      "/admin/model-providers/migrate-secrets?dryRun=true"
    );
  });

  it("rejects a request without a session cookie", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/admin/model-providers/migrate-secrets", {
        method: "POST",
      }),
      { params: Promise.resolve(undefined) }
    );
    expect(response.status).toBe(401);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("relays control-plane errors with their status", async () => {
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(
      Response.json({ error: "Forbidden" }, { status: 403 })
    );
    const response = await post();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Forbidden" });
  });

  it("returns 500 when the control plane is unreachable", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.mocked(controlPlaneUserFetch).mockRejectedValue(new Error("down"));
    expect((await post()).status).toBe(500);
  });
});
