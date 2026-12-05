// @vitest-environment jsdom

import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { SWRConfig, useSWRConfig } from "swr";
import { DEFAULT_ENABLED_MODELS, TEST_MODELS } from "@open-inspect/shared/models";
import { MODEL_PREFERENCES_KEY, useEnabledModels } from "./use-enabled-models";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const NOOP_API_KEY = { id: "noop", apiKey: true, subscription: false };

function wrapper(enabledModels: unknown, providerConnections?: unknown) {
  return function TestWrapper({ children }: { children: ReactNode }) {
    return (
      <SWRConfig
        value={{
          provider: () => new Map(),
          fallback: {
            [MODEL_PREFERENCES_KEY]: {
              enabledModels,
              revision: 1,
              ...(providerConnections === undefined ? {} : { providerConnections }),
            },
          },
          revalidateIfStale: false,
        }}
      >
        {children}
      </SWRConfig>
    );
  };
}

describe("useEnabledModels", () => {
  it("normalizes and removes models that are no longer in the catalog", () => {
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.2", "gpt-5.4", "openai/gpt-5.4"]),
    });
    expect(result.current.enabledModels).toEqual(["openai/gpt-5.4"]);
  });

  it("falls back to defaults when the response has no valid models", () => {
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.2"]),
    });
    expect(result.current.enabledModels).toEqual(DEFAULT_ENABLED_MODELS);
  });

  it("parses provider connections, dropping malformed entries and unknown providers", () => {
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(
        ["openai/gpt-5.4", TEST_MODELS.default],
        [
          NOOP_API_KEY,
          { id: "anthropic", apiKey: false, subscription: true },
          { id: "not-a-provider", apiKey: true, subscription: false },
          "openai",
        ]
      ),
    });
    expect(result.current.providerConnections).toEqual([
      NOOP_API_KEY,
      { id: "anthropic", apiKey: false, subscription: true },
    ]);
    // The enabled set is not filtered by connection: that depends on the harness.
    expect(result.current.enabledModels).toEqual(["openai/gpt-5.4", TEST_MODELS.default]);
  });

  it("leaves the connection status unknown when the response omits it", () => {
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.4"]),
    });
    expect(result.current.providerConnections).toBeUndefined();
  });

  it("ignores the legacy connectedProviders list", () => {
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: function LegacyWrapper({ children }: { children: ReactNode }) {
        return (
          <SWRConfig
            value={{
              provider: () => new Map(),
              fallback: {
                [MODEL_PREFERENCES_KEY]: {
                  enabledModels: ["openai/gpt-5.4"],
                  revision: 1,
                  connectedProviders: ["noop"],
                },
              },
              revalidateIfStale: false,
            }}
          >
            {children}
          </SWRConfig>
        );
      },
    });
    expect(result.current.providerConnections).toBeUndefined();
  });

  it("keeps the connection status when a PATCH response omits it", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ enabledModels: ["openai/gpt-5.4", TEST_MODELS.default], revision: 2 })
        )
    );
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.4"], [NOOP_API_KEY]),
    });
    await act(async () => {
      await result.current.updateModels([{ modelId: TEST_MODELS.default, enabled: true }]);
    });
    expect(result.current.enabledModels).toEqual(["openai/gpt-5.4", TEST_MODELS.default]);
    expect(result.current.providerConnections).toEqual([NOOP_API_KEY]);
  });

  it("stores the authoritative PATCH response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabledModels: ["anthropic/claude-sonnet-4-6"], revision: 2 }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.4"]),
    });

    await act(async () => {
      await result.current.updateModels([{ modelId: "anthropic/claude-haiku-4-5", enabled: true }]);
    });

    expect(fetchMock).toHaveBeenCalledWith(
      MODEL_PREFERENCES_KEY,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({
          changes: [{ modelId: "anthropic/claude-haiku-4-5", enabled: true }],
        }),
      })
    );
    expect(result.current.enabledModels).toEqual(["anthropic/claude-sonnet-4-6"]);
    expect(result.current.saving).toBe(false);
  });

  it("optimistically updates while a save is in flight", async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise((done) => (resolve = done))));
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.4"]),
    });

    let update!: Promise<void>;
    act(() => {
      update = result.current.updateModels([
        { modelId: "anthropic/claude-haiku-4-5", enabled: true },
      ]);
    });
    expect(result.current.enabledModels).toEqual(["openai/gpt-5.4", "anthropic/claude-haiku-4-5"]);
    expect(result.current.saving).toBe(true);

    await act(async () => {
      resolve(
        Response.json({
          enabledModels: ["openai/gpt-5.4", "anthropic/claude-haiku-4-5"],
          revision: 2,
        })
      );
      await update;
    });
    expect(result.current.saving).toBe(false);
  });

  it("does not replace a newer snapshot with a delayed PATCH response", async () => {
    let resolve!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn().mockReturnValue(new Promise((done) => (resolve = done))));
    const { result } = renderHook(
      () => ({ preferences: useEnabledModels(), mutate: useSWRConfig().mutate }),
      { wrapper: wrapper(["openai/gpt-5.4"]) }
    );

    let update!: Promise<void>;
    act(() => {
      update = result.current.preferences.updateModels([
        { modelId: "anthropic/claude-haiku-4-5", enabled: true },
      ]);
    });
    await act(async () => {
      await result.current.mutate(
        MODEL_PREFERENCES_KEY,
        {
          enabledModels: [
            "openai/gpt-5.4",
            "anthropic/claude-haiku-4-5",
            "anthropic/claude-sonnet-4-6",
          ],
          revision: 3,
        },
        { revalidate: false }
      );
    });
    expect(result.current.preferences.enabledModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-sonnet-4-6",
    ]);

    await act(async () => {
      resolve(
        Response.json({
          enabledModels: ["openai/gpt-5.4", "anthropic/claude-haiku-4-5"],
          revision: 2,
        })
      );
      await update;
    });
    expect(result.current.preferences.enabledModels).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-haiku-4-5",
      "anthropic/claude-sonnet-4-6",
    ]);
  });

  it.each([
    null,
    {},
    { enabledModels: [] },
    { enabledModels: [42] },
    { enabledModels: ["unknown/model"] },
  ])("rejects an invalid PATCH response and rolls back: %j", async (response) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => response }));
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: wrapper(["openai/gpt-5.4"]),
    });
    await act(async () => {
      await expect(
        result.current.updateModels([{ modelId: "anthropic/claude-haiku-4-5", enabled: true }])
      ).rejects.toThrow("Invalid model preferences response");
    });
    expect(result.current.enabledModels).toEqual(["openai/gpt-5.4"]);
    expect(result.current.saving).toBe(false);
  });

  it("only dispatches the model preferences resource through the global fetcher", async () => {
    const fetcher = vi.fn(async (_key: string) => ({
      enabledModels: ["openai/gpt-5.4"],
      revision: 1,
    }));
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({ enabledModels: ["anthropic/claude-haiku-4-5"], revision: 2 })
        )
    );
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: ({ children }) => (
        <SWRConfig value={{ provider: () => new Map(), fetcher }}>{children}</SWRConfig>
      ),
    });

    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.updateModels([{ modelId: "anthropic/claude-haiku-4-5", enabled: true }]);
    });
    expect(fetcher.mock.calls.map(([key]) => key)).toEqual([MODEL_PREFERENCES_KEY]);
  });

  it("treats connection status as unknown when a revalidation fails over cached data", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({
        enabledModels: ["openai/gpt-5.4"],
        revision: 1,
        providerConnections: [NOOP_API_KEY],
      })
      .mockRejectedValueOnce(new Error("Read failed"));
    const { result } = renderHook(
      () => ({ models: useEnabledModels(), mutate: useSWRConfig().mutate }),
      {
        wrapper: ({ children }) => (
          <SWRConfig value={{ provider: () => new Map(), fetcher, shouldRetryOnError: false }}>
            {children}
          </SWRConfig>
        ),
      }
    );
    await waitFor(() => expect(result.current.models.providerConnections).toEqual([NOOP_API_KEY]));

    await act(async () => {
      await result.current.mutate(MODEL_PREFERENCES_KEY).catch(() => undefined);
    });

    // SWR keeps the cached list; the hook reports it as unknown rather than stale.
    await waitFor(() => expect(result.current.models.error).toBeInstanceOf(Error));
    expect(result.current.models.providerConnections).toBeUndefined();
    expect(result.current.models.enabledModels).toEqual(["openai/gpt-5.4"]);
  });

  it("exposes read errors and rejects writes before preferences have loaded", async () => {
    const readError = new Error("Read failed");
    const { result } = renderHook(() => useEnabledModels(), {
      wrapper: ({ children }) => (
        <SWRConfig
          value={{
            provider: () => new Map(),
            fetcher: async () => {
              throw readError;
            },
            shouldRetryOnError: false,
          }}
        >
          {children}
        </SWRConfig>
      ),
    });
    await waitFor(() => expect(result.current.error).toBe(readError));
    await expect(
      result.current.updateModels([{ modelId: "openai/gpt-5.4", enabled: true }])
    ).rejects.toThrow("Model preferences must load before saving");
  });
});
