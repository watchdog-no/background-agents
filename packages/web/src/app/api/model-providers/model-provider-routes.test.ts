import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch: vi.fn() }));

import { controlPlaneUserFetch } from "@/lib/control-plane";
import { GET as listProviders } from "./route";
import { POST as create } from "./[provider]/api-keys/route";
import { POST as verifyUnsaved } from "./[provider]/api-keys/verify/route";
import { DELETE, PATCH } from "./[provider]/api-keys/[keyId]/route";
import { POST as verify } from "./[provider]/api-keys/[keyId]/verify/route";
import { PUT as setDefaultApiKey } from "../model-provider-account-defaults/[provider]/api-key/route";

function request(method: string, body?: unknown) {
  return new NextRequest("http://localhost/api/model-providers/noop/api-key", {
    method,
    headers: { Cookie: "openinspect.session_token=value" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("model provider BFF routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(controlPlaneUserFetch).mockImplementation(async () => Response.json({}));
  });

  it("lists providers", async () => {
    await listProviders(new NextRequest("http://localhost/api/model-providers"), {
      params: Promise.resolve(undefined),
    });
    expect(controlPlaneUserFetch).toHaveBeenCalledWith("/model-providers", undefined, {
      timeoutMs: undefined,
    });
  });

  const keyParams = { provider: "noop", keyId: "k".repeat(32) };
  it.each([
    ["POST", create, { fields: { A: "b" } }, {}, "/model-providers/noop/api-keys"],
    ["POST", verifyUnsaved, { fields: {} }, {}, "/model-providers/noop/api-keys/verify"],
    [
      "PATCH",
      PATCH,
      { fields: { A: "b" } },
      keyParams,
      `/model-providers/noop/api-keys/${keyParams.keyId}`,
    ],
    ["DELETE", DELETE, undefined, keyParams, `/model-providers/noop/api-keys/${keyParams.keyId}`],
    [
      "POST",
      verify,
      { fields: {} },
      keyParams,
      `/model-providers/noop/api-keys/${keyParams.keyId}/verify`,
    ],
    [
      "PUT",
      setDefaultApiKey,
      { keyId: keyParams.keyId },
      {},
      "/model-provider-account-defaults/noop/api-key",
    ],
  ] as const)("proxies %s %s", async (method, handler, body, extra, path) => {
    await handler(request(method, body), {
      params: Promise.resolve({ provider: "noop", ...extra }),
    } as never);
    expect(controlPlaneUserFetch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][0]).toBe(path);
    expect(vi.mocked(controlPlaneUserFetch).mock.calls[0][1]).toMatchObject({ method });
  });

  it("rejects unknown providers before proxying", async () => {
    const response = await create(request("POST", { fields: {} }), {
      params: Promise.resolve({ provider: "../secrets" }),
    });
    expect(response.status).toBe(400);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });
});
