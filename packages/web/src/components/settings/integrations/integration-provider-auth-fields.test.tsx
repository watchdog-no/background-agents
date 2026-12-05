// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import {
  IntegrationProviderAuthFields,
  classificationOnlyPinProvider,
  integrationAuthProviders,
  providerSelectionsForHarness,
  savedProviderSelections,
} from "./integration-provider-auth-fields";

expect.extend(matchers);

const { state } = vi.hoisted(() => ({
  state: {
    providers: [] as ModelProviderConnectionStatus[],
    accounts: [] as ModelProviderAccount[],
    canReadAccounts: true,
    defaultsKnown: true,
  },
}));

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      permission === "provider_accounts.read" ? state.canReadAccounts : true,
  }),
}));

vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({ providers: state.providers, loading: false }),
}));
vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    accounts: state.accounts,
    defaults: [],
    defaultsKnown: state.defaultsKnown,
    loading: false,
  }),
}));

afterEach(() => {
  cleanup();
  state.providers = [];
  state.accounts = [];
  state.canReadAccounts = true;
  state.defaultsKnown = true;
});

const KEY_ID = "1".repeat(32);
const ACCOUNT_ID = "a".repeat(32);

function status(
  id: ModelProviderConnectionStatus["id"],
  keyConfigured: boolean
): ModelProviderConnectionStatus {
  return {
    id,
    subscription: null,
    apiKey: keyConfigured
      ? {
          configured: true,
          keys: [{ id: KEY_ID, displayName: "Prod", isDefault: true, fields: {} }],
        }
      : { configured: false },
  };
}

const openaiAccount: ModelProviderAccount = {
  id: ACCOUNT_ID,
  provider: "openai",
  displayName: "Team ChatGPT",
  externalAccountId: null,
  status: "active",
  createdBy: null,
  updatedBy: null,
  lastVerifiedAt: null,
  lastUsedAt: null,
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
};

describe("integrationAuthProviders", () => {
  const providers = [status("noop", true), status("anthropic", true), status("openai", false)];

  it("lists only providers the harness can run that have a usable connection", () => {
    expect(integrationAuthProviders("opencode", {}, providers, [])).toEqual(["anthropic"]);
    expect(integrationAuthProviders("codex", {}, providers, [])).toEqual([]);
    expect(integrationAuthProviders("codex", {}, providers, [openaiAccount])).toEqual(["openai"]);
    expect(integrationAuthProviders("claude", {}, providers, [openaiAccount])).toEqual([
      "anthropic",
    ]);
  });

  it("keeps a pinned provider listed so a stale pin shows", () => {
    expect(
      integrationAuthProviders("opencode", { openai: { mode: "api_key" } }, providers, [])
    ).toEqual(["openai", "anthropic"]);
  });

  it("lists every provider the harness can run while statuses are unknown", () => {
    expect(integrationAuthProviders("claude", {}, [], [])).toEqual(["anthropic"]);
  });

  it("lists every provider the harness can run while accounts are unreadable", () => {
    expect(integrationAuthProviders("codex", {}, providers, undefined)).toEqual(["openai"]);
  });
});

describe("savedProviderSelections", () => {
  it("omits an empty selection", () => {
    expect(savedProviderSelections("opencode", {})).toBeUndefined();
    expect(savedProviderSelections("opencode", { anthropic: { mode: "api_key" } })).toEqual({
      anthropic: { mode: "api_key" },
    });
  });

  it("drops pins for providers the harness does not run", () => {
    const pins = {
      openai: { mode: "provider_account" as const, accountId: ACCOUNT_ID },
      anthropic: { mode: "api_key" as const },
    };
    expect(savedProviderSelections("claude", pins)).toEqual({ anthropic: { mode: "api_key" } });
    expect(savedProviderSelections("codex", { anthropic: { mode: "api_key" } })).toBeUndefined();
    expect(savedProviderSelections("opencode", pins)).toEqual(pins);
  });
});

describe("providerSelectionsForHarness", () => {
  it("keeps an empty override as {} so a repository still overrides with no pins", () => {
    expect(providerSelectionsForHarness("codex", { anthropic: { mode: "api_key" } })).toEqual({});
  });
});

describe("classification pins", () => {
  const HAIKU = "anthropic/claude-haiku-4-5";

  it("names the classification provider only when the harness does not run it", () => {
    expect(classificationOnlyPinProvider("codex", HAIKU)).toBe("anthropic");
    expect(classificationOnlyPinProvider("opencode", HAIKU)).toBeUndefined();
    expect(classificationOnlyPinProvider("claude", "openai/gpt-5.4")).toBe("openai");
    expect(classificationOnlyPinProvider("codex", "noop/default")).toBeUndefined();
    expect(classificationOnlyPinProvider("codex", undefined)).toBeUndefined();
    expect(classificationOnlyPinProvider("codex", "not-a-model")).toBeUndefined();
  });

  it("keeps an API-key pin for the classification provider and drops a subscription pin", () => {
    expect(
      providerSelectionsForHarness(
        "codex",
        { anthropic: { mode: "api_key", accountId: KEY_ID } },
        HAIKU
      )
    ).toEqual({ anthropic: { mode: "api_key", accountId: KEY_ID } });
    expect(savedProviderSelections("codex", { anthropic: { mode: "api_key" } }, HAIKU)).toEqual({
      anthropic: { mode: "api_key" },
    });
    expect(
      savedProviderSelections(
        "codex",
        { anthropic: { mode: "provider_account", accountId: ACCOUNT_ID } },
        HAIKU
      )
    ).toBeUndefined();
    // A pin for a provider that is neither run by the harness nor the classifier's is dropped.
    expect(
      savedProviderSelections("claude", { openai: { mode: "api_key" } }, HAIKU)
    ).toBeUndefined();
  });

  it("offers Default and the API keys of the classification provider, labelled for classification", () => {
    state.providers = [status("anthropic", true)];
    const onChange = vi.fn();
    render(
      <IntegrationProviderAuthFields
        harness="codex"
        value={{}}
        classificationModel={HAIKU}
        onChange={onChange}
      />
    );

    const picker = screen.getByRole("combobox", { name: "Anthropic authentication" });
    expect(screen.getByText(/Used for classification only/)).toBeVisible();
    fireEvent.click(picker);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Prod · Default",
    ]);
  });

  it("shows no classification picker when the harness runs the provider", () => {
    state.providers = [status("anthropic", true)];
    render(
      <IntegrationProviderAuthFields
        harness="opencode"
        value={{}}
        classificationModel={HAIKU}
        onChange={vi.fn()}
      />
    );
    expect(screen.getAllByRole("combobox", { name: "Anthropic authentication" })).toHaveLength(1);
    expect(screen.queryByText(/Used for classification only/)).toBeNull();
  });
});

describe("IntegrationProviderAuthFields", () => {
  it("renders a picker only for connected providers, listing only usable connections", () => {
    state.providers = [status("anthropic", true), status("openai", false), status("xai", false)];
    render(<IntegrationProviderAuthFields harness="opencode" value={{}} onChange={vi.fn()} />);

    const picker = screen.getByRole("combobox", { name: "Anthropic authentication" });
    expect(screen.queryByRole("combobox", { name: "OpenAI authentication" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "xAI authentication" })).toBeNull();
    expect(picker).toHaveTextContent("Prod · Default");

    fireEvent.click(picker);
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Prod · Default",
    ]);
  });

  it("pins a specific subscription account", () => {
    state.providers = [status("openai", true)];
    state.accounts = [openaiAccount];
    const onChange = vi.fn();
    render(<IntegrationProviderAuthFields harness="codex" value={{}} onChange={onChange} />);

    fireEvent.click(screen.getByRole("combobox", { name: "OpenAI authentication" }));
    fireEvent.click(screen.getByRole("option", { name: "Team ChatGPT" }));
    expect(onChange).toHaveBeenCalledWith({
      openai: { mode: "provider_account", accountId: ACCOUNT_ID },
    });
  });

  it("shows an account pin as pinned, not unavailable, when accounts cannot be read", () => {
    state.canReadAccounts = false;
    state.providers = [status("openai", true)];
    render(
      <IntegrationProviderAuthFields
        harness="codex"
        value={{ openai: { mode: "provider_account", accountId: ACCOUNT_ID } }}
        onChange={vi.fn()}
      />
    );
    const picker = screen.getByRole("combobox", { name: "OpenAI authentication" });
    expect(picker).toHaveTextContent("Pinned account");
    expect(picker).not.toHaveTextContent("Unavailable");
    expect(screen.getByText(/Subscription accounts are not listed/)).toBeVisible();
  });

  it("pins the API key, rather than clearing the pin, when the default cannot be read", () => {
    state.canReadAccounts = false;
    state.defaultsKnown = false;
    state.providers = [status("openai", true)];
    const onChange = vi.fn();
    render(
      <IntegrationProviderAuthFields
        harness="codex"
        value={{ openai: { mode: "provider_account", accountId: ACCOUNT_ID } }}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole("combobox", { name: "OpenAI authentication" }));
    // The API key is not labeled as the default it may not be.
    expect(screen.getByRole("option", { name: "Prod" })).toBeVisible();
    expect(screen.queryByRole("option", { name: /· Default/ })).toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Prod" }));
    expect(onChange).toHaveBeenLastCalledWith({ openai: { mode: "api_key", accountId: KEY_ID } });
  });

  it("follows an unreadable default only through the Default connection option", () => {
    state.canReadAccounts = false;
    state.defaultsKnown = false;
    state.providers = [status("openai", true)];
    const onChange = vi.fn();
    render(
      <IntegrationProviderAuthFields
        harness="codex"
        value={{ openai: { mode: "api_key", accountId: KEY_ID } }}
        onChange={onChange}
      />
    );

    fireEvent.click(screen.getByRole("combobox", { name: "OpenAI authentication" }));
    fireEvent.click(screen.getByRole("option", { name: "Default connection" }));
    expect(onChange).toHaveBeenLastCalledWith({});
  });

  it("links to Model Providers when nothing can authenticate the harness", () => {
    state.providers = [status("anthropic", false), status("noop", true)];
    render(<IntegrationProviderAuthFields harness="claude" value={{}} onChange={vi.fn()} />);

    expect(screen.queryByRole("combobox")).toBeNull();
    // noop (an API-key provider) is connected and runnable, so the notice must not claim that
    // nothing is connected: only that there is no authentication to choose.
    const notice = screen.getByText(/No provider authentication to choose for Claude Agent/);
    expect(notice).toBeVisible();
    expect(notice).not.toHaveTextContent(/No connected provider/);
    expect(screen.getByRole("link", { name: "Settings › Model Providers" })).toHaveAttribute(
      "href",
      "/settings?tab=model-providers"
    );
  });
});
