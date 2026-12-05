import { afterEach, describe, expect, it, vi } from "vitest";
import { TEST_MODELS, type ValidModel } from "@open-inspect/shared/models";
import type { Env } from "../types";
import { OUTBOUND_REQUEST_TIMEOUT_MS } from "../request-options";
import { getAuthoritativeModelAvailability, selectableModels } from "./models";

function envReturning(body: unknown): Env {
  return {
    SERVICE_AUTH_SECRET: "test-secret",
    CONTROL_PLANE: { fetch: vi.fn(async () => Response.json(body)) },
  } as unknown as Env;
}

const noop = { id: "noop", apiKey: true, subscription: false } as const;
const claudeSubscription = { id: "anthropic", apiKey: false, subscription: true } as const;

describe("getAuthoritativeModelAvailability", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports a read that outlives the timeout as unavailable", async () => {
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    });
    const env = { SERVICE_AUTH_SECRET: "test-secret", CONTROL_PLANE: { fetch } } as unknown as Env;

    const result = getAuthoritativeModelAvailability(env);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    controller.abort(new DOMException("Timed out", "TimeoutError"));

    await expect(result).resolves.toBeNull();
    expect(timeoutSpy).toHaveBeenCalledWith(OUTBOUND_REQUEST_TIMEOUT_MS);
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
  });

  it("reads provider connections and drops unknown ids", async () => {
    expect(
      await getAuthoritativeModelAvailability(
        envReturning({
          enabledModels: [TEST_MODELS.default],
          connectedProviders: ["noop"],
          providerConnections: [noop, { id: "future-provider", apiKey: true, subscription: false }],
        })
      )
    ).toEqual({ enabledModels: [TEST_MODELS.default], providerConnections: [noop] });
  });

  it("treats a missing or malformed connection list as unknown", async () => {
    // An older control plane sends only `connectedProviders`.
    for (const providerConnections of [undefined, "noop", null]) {
      expect(
        await getAuthoritativeModelAvailability(
          envReturning({
            enabledModels: [TEST_MODELS.default],
            connectedProviders: ["noop"],
            providerConnections,
          })
        )
      ).toEqual({ enabledModels: [TEST_MODELS.default] });
    }
  });
});

describe("selectableModels", () => {
  it("keeps enabled models from connected providers in admin order", () => {
    expect(
      selectableModels(
        {
          enabledModels: [TEST_MODELS.reasoning, "anthropic/claude-haiku-4-5", TEST_MODELS.default],
          providerConnections: [noop],
        },
        "opencode"
      )
    ).toEqual([TEST_MODELS.reasoning, TEST_MODELS.default]);
  });

  it("keeps every enabled model when connection status is unknown", () => {
    expect(selectableModels({ enabledModels: ["anthropic/claude-haiku-4-5"] }, "opencode")).toEqual(
      ["anthropic/claude-haiku-4-5"]
    );
  });

  it("counts a Claude subscription only for a harness that can use it", () => {
    const availability = {
      enabledModels: ["anthropic/claude-haiku-4-5", TEST_MODELS.default] as ValidModel[],
      providerConnections: [noop, claudeSubscription],
    };
    expect(selectableModels(availability, "opencode")).toEqual([TEST_MODELS.default]);
    expect(selectableModels(availability, "claude")).toEqual([
      "anthropic/claude-haiku-4-5",
      TEST_MODELS.default,
    ]);
  });
});
