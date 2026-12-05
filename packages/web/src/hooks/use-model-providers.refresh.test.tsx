// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { SWRConfig } from "swr";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({ hasPermission: () => true }),
}));
vi.mock("@/lib/browser-api-fetch", () => ({
  browserApiFetch: vi.fn(async () => Response.json({ providers: [] })),
}));

import { MODEL_PREFERENCES_KEY, useEnabledModels } from "./use-enabled-models";
import { useModelProviders } from "./use-model-providers";

afterEach(cleanup);

describe("useModelProviders refresh", () => {
  it("also revalidates the model preferences, so pickers see new connections", async () => {
    const fetcher = vi.fn(async (_key: string) => ({
      enabledModels: ["openai/gpt-5.4"],
      revision: 1,
      providerConnections: [],
    }));
    const wrapper = ({ children }: { children: ReactNode }) => (
      <SWRConfig value={{ provider: () => new Map(), fetcher, dedupingInterval: 0 }}>
        {children}
      </SWRConfig>
    );
    const { result } = renderHook(
      () => ({ providers: useModelProviders(), models: useEnabledModels() }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.models.providerConnections).toEqual([]));
    const before = fetcher.mock.calls.filter(([key]) => key === MODEL_PREFERENCES_KEY).length;

    await act(async () => {
      await result.current.providers.refresh();
    });

    expect(fetcher.mock.calls.filter(([key]) => key === MODEL_PREFERENCES_KEY).length).toBe(
      before + 1
    );
  });
});
