import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { controlPlaneUserFetch } from "@/lib/control-plane";
import { GET, PUT } from "./route";

vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch: vi.fn() }));

const context = { params: Promise.resolve({ id: "slack" }) };

describe("integration settings proxy", () => {
  beforeEach(() => vi.resetAllMocks());

  it("relays the classification status from GET unchanged", async () => {
    const body = {
      integrationId: "slack",
      settings: { defaults: { classificationModel: "anthropic/claude-haiku-5-5" } },
      status: {
        configured: false,
        botDeployed: true,
        issues: [
          {
            code: "provider_not_connected",
            provider: "anthropic",
            message: "Add an API key for Anthropic.",
          },
        ],
      },
    };
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(Response.json(body));

    const response = await GET(
      new NextRequest("http://localhost/api/integration-settings/slack"),
      context
    );

    expect(controlPlaneUserFetch).toHaveBeenCalledWith("/integration-settings/slack", undefined, {
      timeoutMs: undefined,
    });
    await expect(response.json()).resolves.toEqual(body);
  });

  it("forwards classificationModel on PUT and relays a 400 with its code", async () => {
    const error = {
      error: "A classification model is required.",
      code: "classification_model_required",
    };
    vi.mocked(controlPlaneUserFetch).mockResolvedValue(Response.json(error, { status: 400 }));
    const payload = JSON.stringify({
      settings: { defaults: { classificationModel: "openai/gpt-5.4" } },
    });

    const response = await PUT(
      new NextRequest("http://localhost/api/integration-settings/slack", {
        method: "PUT",
        headers: { Cookie: "__Secure-openinspect.session_token=session.signature" },
        body: payload,
      }),
      context
    );

    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][1]).toMatchObject({
      method: "PUT",
      body: payload,
    });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual(error);
  });
});
