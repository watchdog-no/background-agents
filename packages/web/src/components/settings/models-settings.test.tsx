// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import { SWRConfig, useSWRConfig } from "swr";
import { toast } from "sonner";
import {
  MODEL_OPTIONS,
  applyModelPreferenceChanges,
  normalizeValidModels,
} from "@open-inspect/shared/models";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import { MODEL_PREFERENCES_KEY, useEnabledModels } from "@/hooks/use-enabled-models";
import { ModelsSettings } from "./models-settings";

expect.extend(matchers);

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function createSaveMock(initial: string[]) {
  let saved = normalizeValidModels(initial);
  let revision = 1;
  return vi.fn(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as {
      changes: Parameters<typeof applyModelPreferenceChanges>[1];
    };
    saved = applyModelPreferenceChanges(saved, body.changes);
    revision += 1;
    return Response.json({ enabledModels: saved, revision });
  });
}

function CachedModels() {
  const { enabledModels } = useEnabledModels();
  return <span data-testid="cached-models">{JSON.stringify(enabledModels)}</span>;
}

function apiKey(id: ProviderConnection["id"]): ProviderConnection {
  return { id, apiKey: true, subscription: false };
}

function renderSettings(
  enabledModels = ["openai/gpt-5.4"],
  children: ReactNode = <ModelsSettings />,
  providerConnections?: ProviderConnection[]
) {
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        fallback: {
          [MODEL_PREFERENCES_KEY]: {
            enabledModels,
            revision: 1,
            ...(providerConnections ? { providerConnections } : {}),
          },
        },
        revalidateIfStale: false,
      }}
    >
      {children}
      <CachedModels />
    </SWRConfig>
  );
}

function getModelSwitch(name: RegExp) {
  const container = screen.getByLabelText(name).parentElement!;
  return within(container).getByRole("switch", { name });
}

describe("ModelsSettings", () => {
  it("shows a skeleton while model preferences load", () => {
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher: () => new Promise(() => {}) }}>
        <ModelsSettings />
      </SWRConfig>
    );

    expect(screen.getByRole("status", { name: "Loading model preferences" })).toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
  });

  it("automatically saves toggles and updates other model selectors", async () => {
    const fetchMock = createSaveMock(["openai/gpt-5.4"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.2", "openai/gpt-5.4"]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/model-preferences",
      expect.objectContaining({ method: "PATCH" })
    );
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: "anthropic/claude-haiku-4-5", enabled: true }],
    });
    expect(JSON.parse(screen.getByTestId("cached-models").textContent!)).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-haiku-4-5",
    ]);
    await user.click(getModelSwitch(/GPT 5.4/));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      changes: [{ modelId: "openai/gpt-5.4", enabled: false }],
    });
  });

  it("toggles a Vertex model whose id contains @ and saves it unchanged", async () => {
    // Derived from the catalog so the test does not pin to a specific model.
    const group = MODEL_OPTIONS.find((g) =>
      g.models.some((m) => m.id.startsWith("google-vertex/"))
    )!;
    const model = group.models.find((m) => m.id.includes("@"))!;
    const fetchMock = createSaveMock(["openai/gpt-5.4"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.4"], <ModelsSettings />, [
      apiKey("openai"),
      apiKey("google-vertex"),
    ]);

    // Display names can repeat across providers, so address the switch by its model id.
    await user.click(document.getElementById(`model-toggle-${model.id}`)!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: model.id, enabled: true }],
    });
    expect(JSON.parse(screen.getByTestId("cached-models").textContent!)).toContain(model.id);
  });

  it("toggles a Bedrock model whose id contains : and saves it unchanged", async () => {
    const id = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";
    const fetchMock = createSaveMock(["openai/gpt-5.4"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.4"], <ModelsSettings />, [
      apiKey("openai"),
      apiKey("amazon-bedrock"),
    ]);

    const toggle = getModelSwitch(/Nova 2 Lite/);
    expect(toggle).toHaveAttribute("id", `model-toggle-${id}`);
    await user.click(toggle);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: id, enabled: true }],
    });
    expect(JSON.parse(screen.getByTestId("cached-models").textContent!)).toContain(id);
  });

  it("automatically saves category actions", async () => {
    const fetchMock = createSaveMock(["openai/gpt-5.4"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings();
    const category = within(screen.getByRole("heading", { name: "Anthropic" }).parentElement!);
    await user.click(category.getByRole("button", { name: "Enable all" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: MODEL_OPTIONS[0].models.map((model) => ({ modelId: model.id, enabled: true })),
    });
    await user.click(category.getByRole("button", { name: "Disable all" }));
    expect(JSON.parse(fetchMock.mock.calls[1][1].body as string)).toEqual({
      changes: MODEL_OPTIONS[0].models.map((model) => ({ modelId: model.id, enabled: false })),
    });
  });

  it("lists unconnected models disabled, with a link to connect their provider", async () => {
    const fetchMock = createSaveMock(["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.4", "anthropic/claude-sonnet-4-6"], <ModelsSettings />, [
      apiKey("openai"),
    ]);

    expect(getModelSwitch(/GPT 5.4/)).toBeEnabled();
    expect(getModelSwitch(/Claude Haiku 4.5/)).toBeDisabled();
    const haikuRow = getModelSwitch(/Claude Haiku 4.5/).parentElement!;
    expect(within(haikuRow).getByText(/Anthropic not connected/)).toBeInTheDocument();
    expect(within(haikuRow).getByRole("link", { name: "Connect provider" })).toHaveAttribute(
      "href",
      "/settings?tab=model-providers"
    );
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    expect(fetchMock).not.toHaveBeenCalled();

    // An enabled model from an unconnected provider can still be switched off.
    expect(getModelSwitch(/Claude Sonnet 4.6/)).toBeEnabled();
    await user.click(getModelSwitch(/Claude Sonnet 4.6/));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: "anthropic/claude-sonnet-4-6", enabled: false }],
    });
  });

  it("hides a category action when none of its models is connected or enabled", () => {
    renderSettings(["openai/gpt-5.4"], <ModelsSettings />, [apiKey("noop")]);
    const category = within(screen.getByRole("heading", { name: "Anthropic" }).parentElement!);
    // No Anthropic model is connected or enabled, so there is nothing to toggle.
    expect(category.queryByRole("button")).not.toBeInTheDocument();
  });

  it("counts a model connected when any harness can use the subscription, and says which", () => {
    renderSettings(["openai/gpt-5.4"], <ModelsSettings />, [
      apiKey("openai"),
      { id: "anthropic", apiKey: false, subscription: true },
    ]);
    // OpenCode cannot use a Claude subscription, but the Claude harness can.
    expect(getModelSwitch(/Claude Haiku 4.5/)).toBeEnabled();
    const haikuRow = getModelSwitch(/Claude Haiku 4.5/).parentElement!;
    expect(
      within(haikuRow).getByText(/Subscription only: runs on Claude Agent/)
    ).toBeInTheDocument();
    expect(
      within(haikuRow).getByRole("link", { name: "Add API key for all harnesses" })
    ).toBeInTheDocument();
    // A provider connected by API key serves every harness: no note.
    const gptRow = getModelSwitch(/GPT 5.4/).parentElement!;
    expect(within(gptRow).queryByText(/Subscription only/)).not.toBeInTheDocument();
  });

  it("enables only connected models with Enable all", async () => {
    const fetchMock = createSaveMock(["openai/gpt-5.4"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(["openai/gpt-5.4"], <ModelsSettings />, [apiKey("openai")]);
    const openai = MODEL_OPTIONS.find((group) => group.category === "OpenAI")!;
    const category = within(screen.getByRole("heading", { name: "OpenAI" }).parentElement!);
    await user.click(category.getByRole("button", { name: "Enable all" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: openai.models.map((model) => ({ modelId: model.id, enabled: true })),
    });
  });

  it("does not save when disabling the last model or last category", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const { unmount } = renderSettings(["openai/gpt-5.2", "openai/gpt-5.4"]);
    await user.click(getModelSwitch(/GPT 5.4/));
    expect(getModelSwitch(/GPT 5.4/)).toBeChecked();
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();
    renderSettings(MODEL_OPTIONS[0].models.map((model) => model.id));
    await user.click(screen.getByRole("button", { name: "Disable all" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getModelSwitch(/Claude Haiku 4.5/)).toBeChecked();
  });

  it.each(["server", "network"])(
    "restores the previous selection after a %s failure and allows retry",
    async (failure) => {
      const fetchMock = vi.fn();
      if (failure === "server") {
        fetchMock.mockResolvedValueOnce({
          ok: false,
          json: async () => ({ error: "Save denied" }),
        });
      } else {
        fetchMock.mockRejectedValueOnce(new Error("Network unavailable"));
      }
      const saveMock = createSaveMock(["openai/gpt-5.4"]);
      fetchMock.mockImplementation(saveMock);
      vi.stubGlobal("fetch", fetchMock);
      const user = userEvent.setup();
      renderSettings();
      const toggle = getModelSwitch(/Claude Haiku 4.5/);
      await user.click(toggle);
      await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
      expect(toggle).not.toBeChecked();
      expect(screen.getByTestId("cached-models")).toHaveTextContent('["openai/gpt-5.4"]');
      expect(toast.error).toHaveBeenCalledWith(
        failure === "server" ? "Save denied" : "Network unavailable"
      );
      await user.click(toggle);
      await waitFor(() => expect(screen.getByRole("status")).toBeEmptyDOMElement());
      expect(toggle).toBeChecked();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    }
  );

  it("uses external cache updates for both the switches and the next save", async () => {
    let updateCache!: ReturnType<typeof useSWRConfig>["mutate"];
    function CacheAccess() {
      // oxlint-disable-next-line react/globals -- test harness captures SWR mutate for the assertions below.
      updateCache = useSWRConfig().mutate;
      return <ModelsSettings />;
    }
    const fetchMock = createSaveMock(["anthropic/claude-sonnet-4-6"]);
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    renderSettings(undefined, <CacheAccess />);
    await act(async () => {
      await updateCache(
        MODEL_PREFERENCES_KEY,
        {
          enabledModels: ["anthropic/claude-sonnet-4-6"],
          revision: 2,
        },
        { revalidate: false }
      );
    });
    expect(getModelSwitch(/GPT 5.4/)).not.toBeChecked();
    expect(getModelSwitch(/Claude Sonnet 4.6/)).toBeChecked();
    await user.click(getModelSwitch(/Claude Haiku 4.5/));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      changes: [{ modelId: "anthropic/claude-haiku-4-5", enabled: true }],
    });
  });

  it("does not offer writable defaults after an initial read failure", async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error("Unavailable"));
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(
      <SWRConfig value={{ provider: () => new Map(), fetcher, shouldRetryOnError: false }}>
        <ModelsSettings />
      </SWRConfig>
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load model preferences");
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
