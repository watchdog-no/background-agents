// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { EnrichedRepository } from "@open-inspect/shared/types/repository-catalog";
import type { Environment } from "@open-inspect/shared/types/environments";
import { HARNESS_IDS, getHarnessLabel } from "@open-inspect/shared/harnesses";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import {
  MAX_SLACK_ROUTING_RULES,
  type IntegrationConfigurationStatus,
  type SlackGlobalConfig,
  type SlackRepoSettings,
} from "@open-inspect/shared/types/integrations";
import { SlackIntegrationSettings } from "./slack-integration-settings";

const authorization = vi.hoisted(() => ({ canManageGlobal: true }));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      permission !== "integrations.manage" || authorization.canManageGlobal,
  }),
}));

const { slackModelOptions } = vi.hoisted(() => ({
  slackModelOptions: [
    {
      category: "Anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" }],
    },
    {
      category: "OpenAI",
      models: [{ id: "openai/gpt-5.4", name: "GPT 5.4" }],
    },
  ],
}));

const modelState = vi.hoisted(() => ({
  providerConnections: undefined as ProviderConnection[] | undefined,
  loading: false,
}));

vi.mock("@/hooks/use-enabled-models", () => ({
  useEnabledModels: () => ({
    enabledModels: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"],
    enabledModelOptions: slackModelOptions,
    providerConnections: modelState.providerConnections,
    loading: modelState.loading,
  }),
}));

/** The classification model setupSWR adds to saved global settings unless told otherwise. */
const CLASSIFIER_MODEL = "anthropic/claude-haiku-4-5";

vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({ accounts: [], defaults: [], loading: false }),
}));
vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({ providers: [], loading: false }),
}));

expect.extend(matchers);

interface RepoSettingsEntry {
  repo: string;
  settings: SlackRepoSettings;
}

const { useSWRMock, mutateMock } = vi.hoisted(() => ({
  useSWRMock: vi.fn(),
  mutateMock: vi.fn(),
}));

vi.mock(import("swr"), async (importOriginal) => ({
  ...(await importOriginal()),
  default: useSWRMock,
  mutate: mutateMock,
}));

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: toastSuccess, error: toastError },
}));

const fetchMock = vi.fn();

/** The cache value a `mutate(key, updater)` call seeds, applied to the current SWR data. */
function seeded(key: string, update: unknown) {
  const current = (useSWRMock.getMockImplementation()?.(key) as { data?: unknown } | undefined)
    ?.data;
  return (typeof update === "function" ? update(current) : update) as {
    settings: SlackGlobalConfig | null;
    status?: IntegrationConfigurationStatus;
  };
}

/** What the latest global-settings `mutate` call seeded, or undefined before one. */
function lastSeeded(key: string) {
  const call = mutateMock.mock.calls.filter(([calledKey]) => calledKey === key).at(-1);
  return call && seeded(call[0] as string, call[1]);
}

function setupSWR(opts: {
  global?: SlackGlobalConfig | null;
  /** Added to non-null global defaults; null leaves them without one (a pre-upgrade row). */
  classificationModel?: string | null;
  status?: IntegrationConfigurationStatus;
  repos?: RepoSettingsEntry[];
  availableRepos?: EnrichedRepository[];
  environments?: Environment[];
  globalLoading?: boolean;
  reposLoading?: boolean;
  environmentsLoading?: boolean;
}) {
  useSWRMock.mockImplementation((key: string) => {
    if (key === "/api/integration-settings/slack") {
      return {
        data:
          opts.global === undefined
            ? undefined
            : {
                settings: withClassifier(opts.global, opts.classificationModel),
                status: opts.status,
              },
        isLoading: opts.globalLoading ?? false,
      };
    }
    if (key === "/api/integration-settings/slack/repos") {
      return {
        data: { repos: opts.repos ?? [] },
        isLoading: opts.reposLoading ?? false,
      };
    }
    if (key === "/api/repos") {
      return {
        data: { repos: opts.availableRepos ?? [] },
        isLoading: false,
      };
    }
    if (key === "/api/environments") {
      if (opts.environmentsLoading) {
        return { data: undefined, isLoading: true };
      }
      return {
        data: { environments: opts.environments ?? [], total: opts.environments?.length ?? 0 },
        isLoading: false,
      };
    }
    return { data: undefined, isLoading: false };
  });
}

function withClassifier(
  global: SlackGlobalConfig | null,
  classificationModel: string | null = CLASSIFIER_MODEL
): SlackGlobalConfig | null {
  if (!global || !classificationModel || global.defaults?.classificationModel) return global;
  return { ...global, defaults: { classificationModel, ...global.defaults } };
}

function getClassificationModelPicker() {
  return screen.getByRole("combobox", { name: /^Classification model / });
}

async function chooseClassificationModel(
  user: ReturnType<typeof userEvent.setup>,
  name = "Claude Haiku 4.5"
) {
  await user.click(getClassificationModelPicker());
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  await user.click(
    await within(await screen.findByRole("listbox")).findByRole("option", {
      name: new RegExp(`^${escaped}`),
    })
  );
}

function environment(id: string, name: string): Environment {
  return {
    id,
    name,
    description: null,
    prebuildEnabled: false,
    createdAt: 1,
    updatedAt: 1,
    repositories: [{ repoOwner: "acme", repoName: "web", repoId: 1, baseBranch: "main" }],
  };
}

function repo(fullName: string): EnrichedRepository {
  return {
    fullName,
    private: false,
    description: null,
    htmlUrl: `https://github.com/${fullName}`,
    defaultBranch: "main",
  } as unknown as EnrichedRepository;
}

beforeEach(() => {
  authorization.canManageGlobal = true;
  modelState.providerConnections = undefined;
  modelState.loading = false;
  fetchMock.mockReset();
  toastSuccess.mockReset();
  toastError.mockReset();
  mutateMock.mockReset();
  useSWRMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function okJson(body: unknown) {
  return {
    ok: true,
    json: async () => body,
  } as Response;
}

describe("SlackIntegrationSettings", () => {
  it("shows skeleton while loading global settings", () => {
    setupSWR({ globalLoading: true });
    const { container } = render(<SlackIntegrationSettings />);
    expect(container.querySelector(".animate-pulse")).not.toBeNull();
  });

  it("renders empty state with master switch off and mentions policy 'allow'", () => {
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    expect(screen.getByRole("heading", { name: "Slack" })).toBeInTheDocument();
    expect(
      screen.getByText(/invite the .*slack.* bot to a channel/i, { selector: "p" })
    ).toBeInTheDocument();

    const masterSwitch = screen.getByRole("switch", { name: /enable agent notifications/i });
    expect(masterSwitch).toHaveAttribute("aria-checked", "false");

    const allowRadio = screen.getByRole("radio", { name: /allow/i }) as HTMLInputElement;
    expect(allowRadio.checked).toBe(true);
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveTextContent(
      "Create workspace-level sessions"
    );
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveAttribute(
      "aria-describedby",
      "slack-unbound-channels-help"
    );
    expect(screen.getByLabelText(/session instructions/i)).toHaveAttribute("maxlength", "10000");
  });

  it("closes the open policy menu when permission is revoked without changing the value", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    const { rerender } = render(<SlackIntegrationSettings />);
    const policy = screen.getByRole("combobox", { name: "Unbound channels" });
    await user.click(policy);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(
      screen.getByRole("option", { name: "Reject requests until the channel is bound" })
    ).toBeInTheDocument();

    authorization.canManageGlobal = false;
    rerender(<SlackIntegrationSettings />);
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(policy).toBeDisabled();
    expect(policy).toHaveAttribute("disabled");
    expect(policy).toHaveTextContent("Create workspace-level sessions");

    authorization.canManageGlobal = true;
    rerender(<SlackIntegrationSettings />);
    expect(policy).toBeEnabled();
    expect(policy).toHaveTextContent("Create workspace-level sessions");
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("closes the open harness menu when permission is revoked without changing the draft", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { model: "openai/gpt-5.4" } } });
    const { rerender } = render(<SlackIntegrationSettings />);
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    const model = screen.getByRole("combobox", { name: "Default model" });
    await user.click(harness);
    expect(screen.getByRole("option", { name: "Claude Agent" })).toBeInTheDocument();

    authorization.canManageGlobal = false;
    rerender(<SlackIntegrationSettings />);
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(harness).toBeDisabled();

    authorization.canManageGlobal = true;
    rerender(<SlackIntegrationSettings />);
    expect(harness).toHaveTextContent("OpenCode");
    expect(model).toHaveTextContent("GPT 5.4");
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("disables the unbound policy without global integration-management permission", async () => {
    const user = userEvent.setup();
    authorization.canManageGlobal = false;
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveAttribute("disabled");
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "Unbound channels" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("resets the unbound policy to workspace while preserving routing rules", async () => {
    const user = userEvent.setup();
    const routingRules = [{ keyword: "frontend", target: "acme/web" }];
    setupSWR({
      global: { defaults: { unboundChannels: "reject", routingRules } },
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    mutateMock.mockImplementation((key: string, update: unknown) => {
      setupSWR({ global: seeded(key, update).settings, availableRepos: [repo("acme/web")] });
    });
    const { rerender } = render(<SlackIntegrationSettings />);
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      settings: { defaults: { routingRules, classificationModel: CLASSIFIER_MODEL } },
    });
    await waitFor(() =>
      expect(lastSeeded("/api/integration-settings/slack")).toEqual({
        settings: { defaults: { routingRules, classificationModel: CLASSIFIER_MODEL } },
      })
    );
    rerender(<SlackIntegrationSettings />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveTextContent(
        "Create workspace-level sessions"
      )
    );
  });

  it("toggling master switch on and saving sends agentNotificationsEnabled: true", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);
    await chooseClassificationModel(user);

    await user.click(screen.getByRole("switch", { name: /enable agent notifications/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/integration-settings/slack");
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: true,
      mentionsPolicy: "allow",
      unboundChannels: "workspace",
    });
    // The routing editor merges against this saved cache snapshot.
    expect(lastSeeded("/api/integration-settings/slack")).toEqual(body);
  });

  it("toggling require linked GitHub account on and saving sends requireLinkedGitHub: true", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);
    const githubSwitch = screen.getByRole("switch", { name: /require linked github account/i });
    expect(githubSwitch).toHaveAttribute("aria-checked", "false");

    await chooseClassificationModel(user);
    await user.click(githubSwitch);
    expect(githubSwitch).toHaveAttribute("aria-checked", "true");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/integration-settings/slack");
    expect(init.method).toBe("PUT");
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: false,
      requireLinkedGitHub: true,
      mentionsPolicy: "allow",
      unboundChannels: "workspace",
    });
  });

  it("toggling require linked GitHub account off omits requireLinkedGitHub on save", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { requireLinkedGitHub: true } } });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);
    const githubSwitch = screen.getByRole("switch", { name: /require linked github account/i });
    expect(githubSwitch).toHaveAttribute("aria-checked", "true");

    await user.click(githubSwitch);
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).not.toHaveProperty("requireLinkedGitHub");
  });

  it("changing mentions policy radio sends the new value on save", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);
    await chooseClassificationModel(user);

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults?.mentionsPolicy).toBe("escape");
  });

  it("saving a selected default model includes the model in global defaults", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);
    await chooseClassificationModel(user);

    const modelSection = screen.getByText("Default model").closest("div")!;
    await user.click(within(modelSection).getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "GPT 5.4" }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults?.model).toBe("openai/gpt-5.4");
  });

  it("explains refusal and recovery when the saved default model is disabled", () => {
    setupSWR({ global: { defaults: { model: "anthropic/claude-opus-4-6" } } });
    render(<SlackIntegrationSettings />);

    expect(
      screen.getByText(
        "Claude Opus 4.6 is disabled in model settings. Slack refuses new sessions using this default. Re-enable it or save an enabled default."
      )
    ).toBeInTheDocument();
  });

  it("clearing the selected default model omits model while preserving other defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          agentNotificationsEnabled: true,
          model: "openai/gpt-5.4",
          mentionsPolicy: "strip",
          routingRules: [{ keyword: "frontend", target: "acme/web" }],
        },
      },
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("button", { name: /use system default/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: true,
      mentionsPolicy: "strip",
      routingRules: [{ keyword: "frontend", target: "acme/web" }],
      unboundChannels: "workspace",
    });
  });

  it("typing session instructions and saving sends them merged into the defaults", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          agentNotificationsEnabled: true,
          mentionsPolicy: "strip",
          model: "openai/gpt-5.4",
          routingRules: [{ keyword: "frontend", target: "acme/web" }],
        },
      },
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "Unbound channels" }));
    await user.click(
      await screen.findByRole("option", { name: "Reject requests until the channel is bound" })
    );
    expect(screen.getByRole("button", { name: /^save$/i })).toBeEnabled();
    await user.type(screen.getByLabelText(/session instructions/i), "Prefer minimal diffs.");
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: true,
      mentionsPolicy: "strip",
      model: "openai/gpt-5.4",
      routingRules: [{ keyword: "frontend", target: "acme/web" }],
      sessionInstructions: "Prefer minimal diffs.",
      unboundChannels: "reject",
    });
  });

  it("clearing session instructions omits the key on save", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          agentNotificationsEnabled: true,
          mentionsPolicy: "strip",
          sessionInstructions: "Prefer minimal diffs.",
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    await user.clear(screen.getByLabelText(/session instructions/i));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string) as { settings: SlackGlobalConfig };
    expect(body.settings.defaults).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: true,
      mentionsPolicy: "strip",
      unboundChannels: "workspace",
    });
  });

  it("renders populated settings with master switch on and policy 'strip'", () => {
    setupSWR({
      global: {
        defaults: {
          agentNotificationsEnabled: true,
          mentionsPolicy: "strip",
        },
      },
    });
    render(<SlackIntegrationSettings />);

    expect(screen.getByRole("switch", { name: /enable agent notifications/i })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect((screen.getByRole("radio", { name: /strip/i }) as HTMLInputElement).checked).toBe(true);
  });

  it("adding a per-repo override posts an empty settings body", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
      repos: [],
      availableRepos: [repo("group/subgroup/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("combobox", { name: /select a repository/i }));
    await user.click(await screen.findByRole("option", { name: "group/subgroup/web" }));
    await user.click(screen.getByRole("button", { name: /add override/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/slack/repos/group%2Fsubgroup/web",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ settings: {} }),
      })
    );
  });

  it("repo override row toggling enabled flag and saving sends override value", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    const row = screen.getByText("acme/web").closest("div")!.parentElement!;
    const overrideToggle = within(row).getByRole("combobox");
    await user.click(overrideToggle);
    await user.click(await screen.findByRole("option", { name: /override.*off/i }));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/slack/repos/acme/web",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ settings: { agentNotificationsEnabled: false } }),
      })
    );
  });

  it("never sends provider selections from a repo override, even with global pins", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          agentNotificationsEnabled: true,
          providerSelections: { anthropic: { mode: "api_key" } },
        },
      },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    const row = screen.getByText("acme/web").closest("div")!.parentElement!;
    await user.click(within(row).getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: /override.*off/i }));
    await user.click(within(row).getByRole("button", { name: /^save$/i }));

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings).not.toHaveProperty("providerSelections");
  });

  it("removing a per-repo override sends DELETE", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
      repos: [{ repo: "acme/web", settings: { agentNotificationsEnabled: false } }],
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));

    render(<SlackIntegrationSettings />);

    const row = screen.getByText("acme/web").closest("div")!.parentElement!;
    await user.click(within(row).getByRole("button", { name: /remove/i }));

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/integration-settings/slack/repos/acme/web",
      expect.objectContaining({ method: "DELETE" })
    );
  });

  // Regression: form must resync when SWR revalidates after the first render.
  it("global form resyncs when settings change from null to populated (not dirty)", () => {
    setupSWR({ global: null });
    const { rerender } = render(<SlackIntegrationSettings />);

    expect(screen.getByRole("switch", { name: /enable agent notifications/i })).toHaveAttribute(
      "aria-checked",
      "false"
    );

    act(() => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "strip",
            sessionInstructions: "Prefer minimal diffs.",
            unboundChannels: "reject",
          },
        },
      });
    });
    rerender(<SlackIntegrationSettings />);

    expect(screen.getByRole("switch", { name: /enable agent notifications/i })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect((screen.getByRole("radio", { name: /strip/i }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByLabelText(/session instructions/i)).toHaveValue("Prefer minimal diffs.");
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveTextContent(
      "Reject requests until the channel is bound"
    );
  });

  // Regression: dirty edits must not be clobbered by SWR revalidation.
  it("global form preserves dirty local edits when settings revalidate", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    const { rerender } = render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("combobox", { name: "Unbound channels" }));
    await user.click(
      await screen.findByRole("option", { name: "Reject requests until the channel is bound" })
    );
    await user.click(screen.getByRole("switch", { name: /enable agent notifications/i }));
    expect(screen.getByRole("switch", { name: /enable agent notifications/i })).toHaveAttribute(
      "aria-checked",
      "true"
    );

    act(() => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: false,
            mentionsPolicy: "strip",
            unboundChannels: "workspace",
          },
        },
      });
    });
    rerender(<SlackIntegrationSettings />);

    expect(screen.getByRole("switch", { name: /enable agent notifications/i })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect((screen.getByRole("radio", { name: /allow/i }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("combobox", { name: "Unbound channels" })).toHaveTextContent(
      "Reject requests until the channel is bound"
    );
  });

  // Regression: per-repo row must resync when entry.settings changes from SWR.
  it("repo override row resyncs mode when entry.settings updates", () => {
    setupSWR({
      global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
      repos: [{ repo: "acme/web", settings: {} }],
      availableRepos: [repo("acme/web")],
    });
    const { rerender } = render(<SlackIntegrationSettings />);

    expect(screen.getByText("Inherit global setting")).toBeInTheDocument();

    act(() => {
      setupSWR({
        global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
        repos: [{ repo: "acme/web", settings: { agentNotificationsEnabled: false } }],
        availableRepos: [repo("acme/web")],
      });
    });
    rerender(<SlackIntegrationSettings />);

    expect(screen.getByText("Override: notifications off")).toBeInTheDocument();
  });

  // Regression: mixed-case override keys still dedupe against the available-repos picker.
  it("dedupes available repos against mixed-case override keys", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
      repos: [{ repo: "ACME/Web", settings: {} }],
      availableRepos: [repo("acme/web"), repo("acme/api")],
    });

    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("combobox", { name: /select a repository/i }));
    expect(screen.queryByRole("option", { name: "acme/web" })).toBeNull();
    expect(await screen.findByRole("option", { name: "acme/api" })).toBeInTheDocument();
  });

  describe("routing rules", () => {
    function routingSection() {
      return screen.getByRole("heading", { name: /routing rules/i }).closest("section")!;
    }

    it("renders existing routing rules from settings", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: false,
            mentionsPolicy: "allow",
            routingRules: [{ keyword: "frontend", target: "acme/web" }],
          },
        },
        availableRepos: [repo("acme/web")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      const keyword = within(section).getByDisplayValue("frontend");
      expect(keyword).toHaveClass("w-full", "sm:w-48");
      expect(keyword.parentElement).toHaveClass("flex-col", "sm:flex-row");
      expect(within(section).getByText("acme/web")).toBeInTheDocument();
    });

    it("saves and reloads a rule with No repository", async () => {
      const user = userEvent.setup();
      setupSWR({
        global: {
          defaults: { routingRules: [{ keyword: "notion", target: "none", targetType: "none" }] },
        },
        availableRepos: [],
      });
      fetchMock.mockResolvedValue(okJson({}));
      render(<SlackIntegrationSettings />);
      const section = routingSection();
      expect(within(section).getByText("No repository")).toBeInTheDocument();
      await user.clear(within(section).getByRole("textbox", { name: /keyword/i }));
      await user.type(within(section).getByRole("textbox", { name: /keyword/i }), "tasks");
      await user.click(within(section).getByRole("button", { name: /save routing rules/i }));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(body.settings.defaults.routingRules).toEqual([
        { keyword: "tasks", target: "none", targetType: "none" },
      ]);
    });

    it("adds a routing rule and saves it merged into the defaults", async () => {
      const user = userEvent.setup();
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            unboundChannels: "reject",
            model: "openai/gpt-5.4",
            sessionInstructions: "Prefer minimal diffs.",
          },
        },
        availableRepos: [repo("acme/web")],
      });
      fetchMock.mockResolvedValue(okJson({}));
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      await user.click(within(section).getByRole("button", { name: /add rule/i }));
      await user.type(within(section).getByRole("textbox", { name: /keyword/i }), "Frontend");
      await user.click(within(section).getByRole("combobox", { name: /routing target/i }));
      await user.click(await screen.findByRole("option", { name: "acme/web" }));
      await user.click(within(section).getByRole("button", { name: /save routing rules/i }));

      expect(fetchMock).toHaveBeenCalledWith(
        "/api/integration-settings/slack",
        expect.objectContaining({ method: "PUT" })
      );
      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
        settings: SlackGlobalConfig;
      };
      // The UI sends the keyword as-typed (trimmed); the control plane is the
      // sole normalizer that lowercases on write.
      expect(body.settings.defaults).toEqual({
        classificationModel: CLASSIFIER_MODEL,
        agentNotificationsEnabled: true,
        mentionsPolicy: "allow",
        unboundChannels: "reject",
        model: "openai/gpt-5.4",
        sessionInstructions: "Prefer minimal diffs.",
        routingRules: [{ keyword: "Frontend", target: "acme/web" }],
      });
    });

    it("omits routingRules on save after the last rule is removed", async () => {
      const user = userEvent.setup();
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [{ keyword: "frontend", target: "acme/web" }],
          },
        },
        availableRepos: [repo("acme/web")],
      });
      fetchMock.mockResolvedValue(okJson({}));
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      await user.click(within(section).getByRole("button", { name: /remove/i }));
      await user.click(within(section).getByRole("button", { name: /save routing rules/i }));

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
        settings: SlackGlobalConfig;
      };
      expect(body.settings.defaults).toEqual({
        classificationModel: CLASSIFIER_MODEL,
        agentNotificationsEnabled: true,
        mentionsPolicy: "allow",
      });
    });

    it("blocks save and shows an error when a rule has no target", async () => {
      const user = userEvent.setup();
      setupSWR({
        global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
        availableRepos: [repo("acme/web")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      await user.click(within(section).getByRole("button", { name: /add rule/i }));
      await user.type(within(section).getByRole("textbox", { name: /keyword/i }), "frontend");
      await user.click(within(section).getByRole("button", { name: /save routing rules/i }));

      expect(toastError).toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    // Rendering MAX_SLACK_ROUTING_RULES + 1 rows (each with a Radix Select) is
    // slow under coverage instrumentation on shared CI runners.
    const OVER_LIMIT_RULES_TEST_TIMEOUT_MS = 15_000;

    it(
      "blocks save and shows an error when more than the maximum rules are defined",
      async () => {
        const user = userEvent.setup();
        const tooMany = Array.from({ length: MAX_SLACK_ROUTING_RULES + 1 }, (_, i) => ({
          keyword: `rule-${i}`,
          target: "acme/web",
        }));
        setupSWR({
          global: {
            defaults: {
              agentNotificationsEnabled: true,
              mentionsPolicy: "allow",
              routingRules: tooMany,
            },
          },
          availableRepos: [repo("acme/web")],
        });
        render(<SlackIntegrationSettings />);

        const section = routingSection();
        // Save is disabled until the form is dirty; edit a keyword (keeping it
        // valid) so the only remaining problem is the over-limit count.
        await user.type(within(section).getAllByLabelText("Routing keyword")[0], "x");
        // getByText avoids getByRole's accessibility-tree scan across 100+ rows.
        await user.click(within(section).getByText("Save routing rules"));

        expect(toastError).toHaveBeenCalledWith(
          expect.stringContaining(String(MAX_SLACK_ROUTING_RULES))
        );
        expect(fetchMock).not.toHaveBeenCalled();
      },
      OVER_LIMIT_RULES_TEST_TIMEOUT_MS
    );

    it("warns when a rule targets a repository that is not accessible", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [{ keyword: "frontend", target: "acme/ghost" }],
          },
        },
        availableRepos: [repo("acme/web")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      expect(within(section).getByText(/not in your accessible repositories/i)).toBeInTheDocument();
    });

    it("adds an environment-targeted rule and saves it with targetType", async () => {
      const user = userEvent.setup();
      setupSWR({
        global: { defaults: { agentNotificationsEnabled: true, mentionsPolicy: "allow" } },
        availableRepos: [repo("acme/web")],
        environments: [environment("env_abc123", "full-stack")],
      });
      fetchMock.mockResolvedValue(okJson({}));
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      await user.click(within(section).getByRole("button", { name: /add rule/i }));
      await user.type(within(section).getByRole("textbox", { name: /keyword/i }), "fullstack");
      await user.click(within(section).getByRole("combobox", { name: /routing target/i }));
      await user.click(await screen.findByRole("option", { name: "full-stack" }));
      await user.click(within(section).getByRole("button", { name: /save routing rules/i }));

      const body = JSON.parse(fetchMock.mock.calls[0][1].body as string) as {
        settings: SlackGlobalConfig;
      };
      expect(body.settings.defaults?.routingRules).toEqual([
        { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
      ]);
    });

    it("renders a stored environment rule showing the environment name", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [
              { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
            ],
          },
        },
        availableRepos: [repo("acme/web")],
        environments: [environment("env_abc123", "full-stack")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      expect(within(section).getByText("full-stack")).toBeInTheDocument();
      expect(within(section).queryByText(/no longer exists/i)).not.toBeInTheDocument();
    });

    it("does not warn about a stored environment rule while environments are loading", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [
              { keyword: "fullstack", target: "env_abc123", targetType: "environment" },
            ],
          },
        },
        availableRepos: [repo("acme/web")],
        environmentsLoading: true,
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      expect(within(section).queryByText(/no longer exists/i)).not.toBeInTheDocument();
    });

    it("warns when a rule targets an environment that no longer exists", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [
              { keyword: "fullstack", target: "env_deleted", targetType: "environment" },
            ],
          },
        },
        availableRepos: [repo("acme/web")],
        environments: [environment("env_abc123", "full-stack")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      expect(within(section).getByText(/environment no longer exists/i)).toBeInTheDocument();
    });

    it("warns when the same keyword is used by more than one rule", () => {
      setupSWR({
        global: {
          defaults: {
            agentNotificationsEnabled: true,
            mentionsPolicy: "allow",
            routingRules: [
              { keyword: "frontend", target: "acme/web" },
              { keyword: "frontend", target: "acme/api" },
            ],
          },
        },
        availableRepos: [repo("acme/web"), repo("acme/api")],
      });
      render(<SlackIntegrationSettings />);

      const section = routingSection();
      // Both conflicting rows are flagged.
      expect(within(section).getAllByText(/used by more than one rule/i)).toHaveLength(2);
    });
  });
});

describe("SlackIntegrationSettings harness", () => {
  async function optionNames(user: ReturnType<typeof userEvent.setup>, trigger: HTMLElement) {
    await user.click(trigger);
    const names = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.textContent);
    await user.keyboard("{Escape}");
    return names;
  }

  async function savedDefaults(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    const [, init] = fetchMock.mock.calls[0];
    return (JSON.parse(init.body as string) as { settings: SlackGlobalConfig }).settings.defaults;
  }

  it("offers every harness and filters the default models to those it can run", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    const model = screen.getByRole("combobox", { name: "Default model" });

    expect(harness).toHaveTextContent("OpenCode");
    expect(harness).toHaveAttribute("aria-describedby", "slack-harness-help");
    expect(await optionNames(user, harness)).toEqual(HARNESS_IDS.map(getHarnessLabel));
    expect(await optionNames(user, model)).toEqual(["Claude Sonnet 4.6", "GPT 5.4"]);

    await user.click(harness);
    await user.click(
      await within(await screen.findByRole("listbox")).findByRole("option", {
        name: "Claude Agent",
      })
    );

    expect(await optionNames(user, model)).toEqual(["Claude Sonnet 4.6"]);
  });

  it("clears a default model the selected harness cannot run and requires a new one before saving", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { model: "openai/gpt-5.4", mentionsPolicy: "strip" } } });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);
    const harness = screen.getByRole("combobox", { name: "Agent harness" });

    await user.click(harness);
    await user.click(
      await within(await screen.findByRole("listbox")).findByRole("option", {
        name: "Claude Agent",
      })
    );

    const model = screen.getByRole("combobox", { name: "Default model" });
    expect(model).toHaveTextContent("Choose a model");
    expect(screen.getByText(/Choose a default model Claude Agent can run/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Use system default" })).not.toBeInTheDocument();

    await user.click(model);
    await user.click(
      await within(await screen.findByRole("listbox")).findByRole("option", {
        name: "Claude Sonnet 4.6",
      })
    );

    expect(await savedDefaults(user)).toEqual({
      classificationModel: CLASSIFIER_MODEL,
      agentNotificationsEnabled: false,
      harness: "claude",
      model: "anthropic/claude-sonnet-4-6",
      mentionsPolicy: "strip",
      unboundChannels: "workspace",
    });
  });

  it("omits the harness when saving the default harness", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: { harness: "claude", model: "anthropic/claude-sonnet-4-6" } },
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    expect(harness).toHaveTextContent("Claude Agent");

    await user.click(harness);
    await user.click(
      await within(await screen.findByRole("listbox")).findByRole("option", { name: "OpenCode" })
    );

    const defaults = await savedDefaults(user);
    expect(defaults).not.toHaveProperty("harness");
    expect(defaults).toMatchObject({ model: "anthropic/claude-sonnet-4-6" });
  });

  it("asks for a default model when saved settings use Claude Agent without one", () => {
    setupSWR({ global: { defaults: { harness: "claude" } } });
    render(<SlackIntegrationSettings />);

    expect(screen.getByText(/Choose a default model Claude Agent can run/)).toBeInTheDocument();
  });
});

describe("SlackIntegrationSettings classification model", () => {
  async function classifierOptionNames(user: ReturnType<typeof userEvent.setup>) {
    await user.click(getClassificationModelPicker());
    const names = within(screen.getByRole("listbox"))
      .getAllByRole("option")
      .map((option) => option.querySelector("span")?.textContent ?? option.textContent);
    await user.keyboard("{Escape}");
    return names;
  }

  it("offers only models of providers connected by API key and explains subscriptions", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [
      { id: "anthropic", apiKey: true, subscription: false },
      { id: "openai", apiKey: false, subscription: true },
    ];
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    const names = await classifierOptionNames(user);
    expect(names).toContain("Claude Haiku 4.5");
    expect(names.some((name) => name?.startsWith("GPT"))).toBe(false);
    expect(names.some((name) => name?.startsWith("Noop"))).toBe(false);

    await user.click(getClassificationModelPicker());
    expect(within(screen.getByRole("listbox")).getByText("Fast and efficient")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(
      screen.getByText(/OpenAI is connected by subscription only, so its models are not offered/)
    ).toBeInTheDocument();
  });

  it("offers noop models only when the control plane lists noop as connected", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [{ id: "noop", apiKey: true, subscription: false }];
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    expect(await classifierOptionNames(user)).toEqual(["Noop", "Noop Reasoning", "Noop Codex"]);
  });

  it("shows an empty state linking to Model Providers when nothing is selectable", () => {
    modelState.providerConnections = [{ id: "anthropic", apiKey: false, subscription: true }];
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    const notice = screen.getByText(/No model can be used for classification/);
    expect(notice).toHaveTextContent("Classification needs an API key for Anthropic or OpenAI");
    expect(
      within(notice).getByRole("link", { name: "Settings › Model Providers" })
    ).toHaveAttribute("href", "/settings?tab=model-providers");
    expect(getClassificationModelPicker()).toBeDisabled();
  });

  it("requires a classification model before saving", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("switch", { name: /enable agent notifications/i }));
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(screen.getByText("Choose a classification model to save these settings.")).toBeVisible();

    await chooseClassificationModel(user);
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults.classificationModel).toBe(CLASSIFIER_MODEL);
  });

  it("keeps a saved model that is no longer usable visible and flagged", async () => {
    const user = userEvent.setup();
    modelState.providerConnections = [
      { id: "anthropic", apiKey: true, subscription: false },
      { id: "openai", apiKey: false, subscription: true },
    ];
    setupSWR({
      global: { defaults: { mentionsPolicy: "strip" } },
      classificationModel: "openai/gpt-5.4",
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    expect(getClassificationModelPicker()).toHaveTextContent("GPT 5.4 (OpenAI API key needed)");
    expect(
      screen.getByText(/subscriptions can't be used for classification/, {
        selector: "p[role=status]",
      })
    ).toBeVisible();

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults.classificationModel).toBe("openai/gpt-5.4");
  });

  it.each([
    ["classification_model_required", "A classification model is required."],
    ["classification_model_unsupported", 'Model "x" cannot be used for classification.'],
    ["provider_not_connected", "Classification needs an API key for OpenAI."],
  ])("shows the %s save error beside the picker", async (code, error) => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } } });
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ error, code }) });
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    expect(toastError).toHaveBeenCalledWith(error);
  });

  it("clears a provider save error when the session model or harness changes", async () => {
    const user = userEvent.setup();
    const error = 'Model "openai/gpt-5.4" needs a connection for OpenAI.';
    setupSWR({ global: { defaults: { mentionsPolicy: "strip", model: "openai/gpt-5.4" } } });
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error, code: "provider_not_connected" }),
    });
    render(<SlackIntegrationSettings />);

    const failSave = async (radio: RegExp) => {
      await user.click(screen.getByRole("radio", { name: radio }));
      await user.click(screen.getByRole("button", { name: /^save$/i }));
      expect(await screen.findByRole("alert")).toHaveTextContent(error);
    };

    await failSave(/escape/i);
    await user.click(screen.getByRole("combobox", { name: "Default model" }));
    await user.click(await screen.findByRole("option", { name: "Claude Sonnet 4.6" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await failSave(/allow/i);
    await user.click(screen.getByRole("combobox", { name: "Agent harness" }));
    await user.click(await screen.findByRole("option", { name: getHarnessLabel("claude") }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps an API-key pin for a classifier provider Codex doesn't run through save and a harness change", async () => {
    const user = userEvent.setup();
    const anthropicKeyPin = { mode: "api_key" as const, accountId: "k".repeat(32) };
    setupSWR({
      global: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-5.4",
          providerSelections: { anthropic: anthropicKeyPin },
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);
    expect(screen.getByText(/Used for classification only/)).toBeVisible();

    const savedPins = (call: number) =>
      JSON.parse(fetchMock.mock.calls[call][1].body as string).settings.defaults.providerSelections;

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(savedPins(0)).toEqual({ anthropic: anthropicKeyPin });

    // Through a harness round trip in the form the pin survives. Codex cannot run the mocked
    // OpenAI models, so save on OpenCode (which runs Anthropic, so the pin is a session pin there).
    const harness = screen.getByRole("combobox", { name: "Agent harness" });
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: getHarnessLabel("opencode") }));
    expect(screen.queryByText(/Used for classification only/)).not.toBeInTheDocument();
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: getHarnessLabel("codex") }));
    expect(screen.getByText(/Used for classification only/)).toBeVisible();
    await user.click(harness);
    await user.click(await screen.findByRole("option", { name: getHarnessLabel("opencode") }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(savedPins(1)).toEqual({ anthropic: anthropicKeyPin });
  });

  it("drops a subscription pin for a classifier provider Codex doesn't run", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: {
        defaults: {
          harness: "codex",
          model: "openai/gpt-5.4",
          providerSelections: {
            anthropic: { mode: "provider_account", accountId: "a".repeat(32) },
          },
        },
      },
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults).not.toHaveProperty("providerSelections");
  });

  it("disables every Defaults control while a save is in flight", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } } });
    let finishSave: (response: Response) => void = () => {};
    fetchMock.mockReturnValue(
      new Promise<Response>((resolve) => {
        finishSave = resolve;
      })
    );
    render(<SlackIntegrationSettings />);
    const controls = [
      getClassificationModelPicker(),
      ...screen.getAllByRole("switch"),
      screen.getByRole("combobox", { name: /unbound channels/i }),
      screen.getByRole("combobox", { name: "Default model" }),
      screen.getByLabelText("Session Instructions"),
      ...screen.getAllByRole("radio"),
    ];

    await chooseClassificationModel(user, "GPT 5.4");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => controls.forEach((control) => expect(control).toBeDisabled()));

    await act(async () => finishSave(okJson({})));
    await waitFor(() => controls.forEach((control) => expect(control).toBeEnabled()));
  });

  it("reset keeps the classification model even without routing rules", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } } });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));

    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      settings: { defaults: { classificationModel: CLASSIFIER_MODEL } },
    });
  });

  it("reset resends an unsupported saved model unchanged and keeps the status issue", async () => {
    const user = userEvent.setup();
    const key = "/api/integration-settings/slack";
    const status: IntegrationConfigurationStatus = {
      configured: false,
      botDeployed: true,
      issues: [
        {
          code: "classification_model_unsupported",
          message: "Noop cannot be used for classification.",
        },
      ],
    };
    modelState.providerConnections = [{ id: "anthropic", apiKey: true, subscription: false }];
    setupSWR({
      global: { defaults: { mentionsPolicy: "strip" } },
      classificationModel: "noop/default",
      status,
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);
    expect(screen.getByRole("status", { name: "Not configured" })).toHaveTextContent(
      "Noop cannot be used for classification."
    );

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      settings: { defaults: { classificationModel: "noop/default" } },
    });
    await waitFor(() => expect(lastSeeded(key)?.status).toEqual(status));
  });

  it("reset deletes the row when neither rules nor a classification model are saved", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } }, classificationModel: null });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));

    expect(fetchMock.mock.calls[0][1].method).toBe("DELETE");
  });

  it("reset of a pre-upgrade row with routing rules waits for a classification model", async () => {
    const user = userEvent.setup();
    const routingRules = [{ keyword: "frontend", target: "acme/web" }];
    setupSWR({
      global: { defaults: { routingRules } },
      classificationModel: null,
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    expect(screen.getByRole("button", { name: /save routing rules/i })).toBeDisabled();
    expect(
      screen.getByText("Save a classification model under Defaults before saving routing rules.")
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Choose a classification model before resetting"
    );

    await chooseClassificationModel(user);
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body as string)).toEqual({
      settings: { defaults: { routingRules, classificationModel: CLASSIFIER_MODEL } },
    });
  });

  it("shows a not-configured notice from the status when the bot is deployed", () => {
    setupSWR({
      global: null,
      status: {
        configured: false,
        botDeployed: true,
        issues: [
          { code: "classification_not_configured", message: "No classification model is set." },
        ],
      },
    });
    render(<SlackIntegrationSettings />);

    const notice = screen.getByRole("status", { name: "Not configured" });
    expect(notice).toHaveTextContent(
      "No classification model is set. Fix it under Classification model below."
    );
    expect(within(notice).queryByRole("link")).not.toBeInTheDocument();
  });

  it.each([
    ["provider_not_connected", "Add an API key for Anthropic."],
    ["provider_auth_failed", "The Anthropic API key was rejected."],
  ])("points a %s issue to Model Providers with the backend message", (code, message) => {
    setupSWR({
      global: null,
      status: {
        configured: false,
        botDeployed: true,
        // An issue code this build may not know yet is still shown as is.
        issues: [{ code, message } as IntegrationConfigurationStatus["issues"][number]],
      },
    });
    render(<SlackIntegrationSettings />);

    const notice = screen.getByRole("status", { name: "Not configured" });
    expect(notice).toHaveTextContent(message);
    expect(
      within(notice).getByRole("link", { name: "Settings › Model Providers" })
    ).toHaveAttribute("href", "/settings?tab=model-providers");
  });

  it.each([
    ["the bot is not deployed", { configured: false, botDeployed: false }],
    ["it is configured", { configured: true, botDeployed: true }],
  ])("hides the not-configured notice when %s", (_label, flags) => {
    setupSWR({ global: null, status: { ...flags, issues: [] } });
    render(<SlackIntegrationSettings />);
    expect(screen.queryByRole("status", { name: "Not configured" })).not.toBeInTheDocument();
  });

  function routingSection() {
    return screen.getByRole("heading", { name: /routing rules/i }).closest("section")!;
  }

  it("reset deletes the row instead of saving an unsaved pick when no rules exist", async () => {
    const user = userEvent.setup();
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } }, classificationModel: null });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await chooseClassificationModel(user);
    await user.click(screen.getByRole("button", { name: "Reset to defaults" }));
    await user.click(screen.getByRole("button", { name: "Reset" }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].method).toBe("DELETE");
  });

  it("gates routing rules on a saved classification model", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null, availableRepos: [repo("acme/web")] });
    render(<SlackIntegrationSettings />);
    await user.click(within(routingSection()).getByRole("button", { name: /add rule/i }));
    expect(
      within(routingSection()).getByRole("button", { name: /save routing rules/i })
    ).toBeDisabled();
    expect(
      within(routingSection()).getByText(
        "Save a classification model under Defaults before saving routing rules."
      )
    ).toBeVisible();
  });

  it("saves routing rules with the saved classification model", async () => {
    const user = userEvent.setup();
    setupSWR({
      global: { defaults: {} },
      classificationModel: "openai/gpt-5.4",
      availableRepos: [repo("acme/web")],
    });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);
    const section = routingSection();
    expect(
      within(section).queryByText(
        "Save a classification model under Defaults before saving routing rules."
      )
    ).not.toBeInTheDocument();
    await user.click(within(section).getByRole("button", { name: /add rule/i }));
    await user.type(within(section).getByRole("textbox", { name: /keyword/i }), "web");
    await user.click(within(section).getByRole("combobox", { name: /routing target/i }));
    await user.click(await screen.findByRole("option", { name: "acme/web" }));
    await user.click(within(section).getByRole("button", { name: /save routing rules/i }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.settings.defaults.classificationModel).toBe("openai/gpt-5.4");
  });

  it("disables the picker while connections load", () => {
    modelState.loading = true;
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    expect(getClassificationModelPicker()).toBeDisabled();
    expect(screen.queryByText(/Connection status is unavailable/)).not.toBeInTheDocument();
  });

  it("offers unfiltered models with a hint when connections are unknown", async () => {
    const user = userEvent.setup();
    setupSWR({ global: null });
    render(<SlackIntegrationSettings />);

    expect(
      screen.getByText(
        "Connection status is unavailable, so the list is not filtered. Saving checks the model."
      )
    ).toBeVisible();
    const names = await classifierOptionNames(user);
    expect(names).toEqual(expect.arrayContaining(["Claude Haiku 4.5", "GPT 5.4"]));
    expect(names.some((name) => name?.startsWith("Noop"))).toBe(false);
  });

  it("keeps the cached status after a save that leaves the model unchanged, drops it otherwise", async () => {
    const user = userEvent.setup();
    const key = "/api/integration-settings/slack";
    const status: IntegrationConfigurationStatus = {
      configured: false,
      botDeployed: true,
      issues: [{ code: "provider_not_connected", message: "Add an API key for Anthropic." }],
    };
    setupSWR({ global: { defaults: { mentionsPolicy: "strip" } }, status });
    fetchMock.mockResolvedValue(okJson({}));
    render(<SlackIntegrationSettings />);

    await user.click(screen.getByRole("radio", { name: /escape/i }));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(lastSeeded(key)?.status).toEqual(status));

    await chooseClassificationModel(user, "GPT 5.4");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() =>
      expect(lastSeeded(key)?.settings?.defaults?.classificationModel).toBe("openai/gpt-5.4")
    );
    expect(lastSeeded(key)?.status).toBeUndefined();
  });
});
