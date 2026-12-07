// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { toast } from "sonner";
import type {
  ModelProviderAccount,
  ModelProviderAccountDefault,
} from "@open-inspect/shared/types/provider-accounts";
import type {
  ModelProviderApiKeyStatus,
  ModelProviderConnectionStatus,
} from "@open-inspect/shared/model-providers";
import { ProviderAccountsSettings } from "./provider-accounts-settings";
import { CHATGPT_DEVICE_AUTHORIZATION_SETTINGS_URL } from "./provider-device-authorization-dialog";
import { ANTHROPIC_CREDENTIAL_ROTATION_WARNING } from "./provider-authorization-code-dialog";

expect.extend(matchers);
afterEach(cleanup);

const refresh = vi.fn();
const runAction = vi.fn();
const setDefault = vi.fn();
const renameAccount = vi.fn();
const startAuthorization = vi.fn();
const pollAuthorization = vi.fn();
const cancelAuthorization = vi.fn();
const reconnectAccount = vi.fn();
const connectAccount = vi.fn();
const archiveAccount = vi.fn();
const startAuthorizationCode = vi.fn();
const completeAuthorizationCode = vi.fn();
const cancelAuthorizationCode = vi.fn();
const providers = [
  { provider: "openai" as const, displayName: "OpenAI", subscriptionName: "ChatGPT" },
  { provider: "xai" as const, displayName: "xAI", subscriptionName: "SuperGrok" },
  { provider: "anthropic" as const, displayName: "Anthropic", subscriptionName: "Claude" },
];
const account = {
  id: "a".repeat(32),
  provider: "openai" as const,
  displayName: "Team ChatGPT",
  externalAccountId: "acct_public",
  status: "active" as const,
  createdBy: null,
  updatedBy: null,
  lastVerifiedAt: null,
  lastUsedAt: null,
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
};
const claudeAccount = {
  ...account,
  id: "f".repeat(32),
  provider: "anthropic" as const,
  displayName: "Team Claude",
  externalAccountId: null,
};
const authorizationCodeStart = {
  transactionId: "9".repeat(64),
  provider: "anthropic" as const,
  operation: "create" as const,
  authorizationUrl: "https://claude.ai/oauth/authorize?state=abc",
  expiresAt: Date.now() + 60_000,
  expiresInMs: 60_000,
};
const KEY_A = "1".repeat(32);
const KEY_B = "2".repeat(32);
function storedKey(
  id: string,
  overrides: Partial<ModelProviderApiKeyStatus> = {}
): ModelProviderApiKeyStatus {
  return {
    id,
    displayName: "API key",
    isDefault: false,
    fields: { OPENAI_API_KEY: { kind: "secret", set: true, last4: "1234" } },
    ...overrides,
  };
}
function defaultRow(
  providerAccountId: string,
  defaultApiKeyAccountId: string | null
): ModelProviderAccountDefault {
  return {
    provider: "openai",
    providerAccountId,
    defaultApiKeyAccountId,
    createdBy: null,
    updatedBy: null,
    createdAt: 1,
    updatedAt: 1,
  };
}
let accountsResult: ModelProviderAccount[];
let defaultsResult: ModelProviderAccountDefault[];
let allowedPermissions: Set<string> | null;

vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: () => ({
    hasPermission: (permission: string) =>
      allowedPermissions === null || allowedPermissions.has(permission),
  }),
}));

vi.mock("@/hooks/use-provider-accounts", () => ({
  useProviderAccounts: () => ({
    providers,
    accounts: accountsResult,
    defaults: defaultsResult,
    loading: false,
    error: undefined,
    refresh,
  }),
  runProviderAccountAction: (...args: unknown[]) => runAction(...args),
  archiveProviderAccount: (...args: unknown[]) => archiveAccount(...args),
  connectProviderAccount: (...args: unknown[]) => connectAccount(...args),
  reconnectProviderAccount: (...args: unknown[]) => reconnectAccount(...args),
  renameProviderAccount: (...args: unknown[]) => renameAccount(...args),
  setProviderAccountDefault: (...args: unknown[]) => setDefault(...args),
  setProviderDefaultApiKey: (...args: unknown[]) => setDefaultApiKey(...args),
  startProviderDeviceAuthorization: (...args: unknown[]) => startAuthorization(...args),
  pollProviderDeviceAuthorization: (...args: unknown[]) => pollAuthorization(...args),
  cancelProviderDeviceAuthorization: (...args: unknown[]) => cancelAuthorization(...args),
  startProviderAuthorizationCode: (...args: unknown[]) => startAuthorizationCode(...args),
  completeProviderAuthorizationCode: (...args: unknown[]) => completeAuthorizationCode(...args),
  cancelProviderAuthorizationCode: (...args: unknown[]) => cancelAuthorizationCode(...args),
}));

let modelProvidersResult: ModelProviderConnectionStatus[];
const refreshStatuses = vi.fn();
const removeApiKey = vi.fn();
const verifyApiKey = vi.fn();
const renameApiKey = vi.fn();
const setDefaultApiKey = vi.fn();

vi.mock("@/hooks/use-model-providers", () => ({
  useModelProviders: () => ({
    providers: modelProvidersResult,
    loading: false,
    error: undefined,
    refresh: refreshStatuses,
  }),
  removeProviderApiKey: (...args: unknown[]) => removeApiKey(...args),
  verifyProviderApiKey: (...args: unknown[]) => verifyApiKey(...args),
  addProviderApiKey: vi.fn(),
  updateProviderApiKey: vi.fn(),
  renameProviderApiKey: (...args: unknown[]) => renameApiKey(...args),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe("ProviderAccountsSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    refresh.mockResolvedValue(undefined);
    runAction.mockResolvedValue(undefined);
    setDefault.mockResolvedValue(undefined);
    setDefaultApiKey.mockResolvedValue(undefined);
    renameAccount.mockResolvedValue(undefined);
    startAuthorization.mockResolvedValue({
      transactionId: "b".repeat(64),
      provider: "openai",
      operation: "create",
      userCode: "ABCD-EFGH",
      verificationUrl: "https://auth.openai.com/codex/device",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 10_000,
    });
    pollAuthorization.mockImplementation(() => new Promise(() => undefined));
    cancelAuthorization.mockResolvedValue(undefined);
    reconnectAccount.mockResolvedValue(undefined);
    connectAccount.mockResolvedValue(undefined);
    startAuthorizationCode.mockResolvedValue(authorizationCodeStart);
    completeAuthorizationCode.mockImplementation(() => new Promise(() => undefined));
    cancelAuthorizationCode.mockResolvedValue(undefined);
    refreshStatuses.mockResolvedValue(undefined);
    removeApiKey.mockResolvedValue(undefined);
    verifyApiKey.mockResolvedValue({ ok: true });
    modelProvidersResult = [
      {
        id: "openai",
        subscription: { connected: true, accounts: 1 },
        apiKey: { configured: false },
      },
      { id: "xai", subscription: { connected: false, accounts: 0 }, apiKey: { configured: false } },
      {
        id: "anthropic",
        subscription: { connected: false, accounts: 0 },
        apiKey: { configured: false },
      },
    ];
    accountsResult = [account];
    defaultsResult = [];
    allowedPermissions = null;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  describe("migration hint", () => {
    const disconnected: ModelProviderConnectionStatus[] = [
      {
        id: "openai",
        subscription: { connected: false, accounts: 0 },
        apiKey: { configured: false },
      },
      { id: "xai", subscription: { connected: false, accounts: 0 }, apiKey: { configured: false } },
    ];
    const hint = () => screen.queryByRole("link", { name: "Settings > Migrations" });

    it("links admins to Migrations when no provider is connected", () => {
      modelProvidersResult = disconnected;
      accountsResult = [];

      render(<ProviderAccountsSettings />);

      expect(hint()).toHaveAttribute("href", "/settings?tab=migrations");
    });

    it("is hidden once any provider is connected", () => {
      modelProvidersResult = [
        disconnected[0],
        { ...disconnected[1], apiKey: { configured: true } },
      ];

      render(<ProviderAccountsSettings />);

      expect(hint()).not.toBeInTheDocument();
    });

    it("is hidden from users who cannot run migrations", () => {
      modelProvidersResult = disconnected;
      accountsResult = [];
      allowedPermissions = new Set(["provider_accounts.read", "provider_accounts.manage"]);

      render(<ProviderAccountsSettings />);

      expect(hint()).not.toBeInTheDocument();
    });
  });

  it("keeps read-only account details visible without management actions", () => {
    allowedPermissions = new Set(["provider_accounts.read"]);

    render(<ProviderAccountsSettings />);

    expect(screen.getByText("Team ChatGPT")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Connect ChatGPT subscription" })
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "More actions for Team ChatGPT" })
    ).not.toBeInTheDocument();
  });

  it("reconnects OpenAI through device authorization with the selected account id", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(
      await screen.findByRole("heading", { name: "Reconnect Team ChatGPT" })
    ).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("openai", {
      operation: "reconnect",
      providerAccountId: account.id,
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Account ID")).not.toBeInTheDocument();
  });

  it("starts OpenAI add, renders exact external links, and copies the device code", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect ChatGPT subscription" }));

    expect(await screen.findByText("ABCD-EFGH")).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("openai", {
      operation: "create",
      displayName: "ChatGPT account",
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Account ID")).not.toBeInTheDocument();

    const settingsLink = screen.getByRole("link", { name: "Open ChatGPT Settings" });
    const authorizationLink = screen.getByRole("link", { name: "Open Device Authorization" });
    expect(settingsLink).toHaveAttribute("href", CHATGPT_DEVICE_AUTHORIZATION_SETTINGS_URL);
    expect(settingsLink).toHaveAttribute("target", "_blank");
    expect(settingsLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(authorizationLink).toHaveAttribute("href", "https://auth.openai.com/codex/device");
    expect(authorizationLink).toHaveAttribute("target", "_blank");
    expect(authorizationLink).toHaveAttribute("rel", "noopener noreferrer");

    fireEvent.click(screen.getByRole("button", { name: "Copy device code" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith("ABCD-EFGH"));
  });

  it("refreshes account state and closes after polling connects", async () => {
    startAuthorization.mockResolvedValue({
      transactionId: "b".repeat(64),
      provider: "openai",
      operation: "create",
      userCode: "ABCD-EFGH",
      verificationUrl: "https://auth.openai.com/codex/device",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 1,
    });
    pollAuthorization.mockResolvedValue({
      status: "connected",
      account,
      reconnectedExisting: false,
      completedAt: Date.now(),
    });

    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect ChatGPT subscription" }));

    await waitFor(() => expect(pollAuthorization).toHaveBeenCalled());
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your ChatGPT account" })
      ).not.toBeInTheDocument()
    );
    expect(toast.success).toHaveBeenCalledWith("ChatGPT account connected");
    expect(cancelAuthorization).not.toHaveBeenCalled();
  });

  it("cancels an unfinished authorization when the dialog closes", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect ChatGPT subscription" }));
    await screen.findByText("ABCD-EFGH");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(cancelAuthorization).toHaveBeenCalledWith("openai", "b".repeat(64)));
  });

  it("retry starts a fresh authorization request", async () => {
    startAuthorization
      .mockRejectedValueOnce(new Error("OpenAI is temporarily unavailable"))
      .mockResolvedValueOnce({
        transactionId: "c".repeat(64),
        provider: "openai",
        operation: "create",
        userCode: "FRESH-CODE",
        verificationUrl: "https://auth.openai.com/codex/device",
        expiresAt: Date.now() + 60_000,
        expiresInMs: 60_000,
        pollIntervalMs: 10_000,
      });

    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect ChatGPT subscription" }));
    expect(await screen.findByText("OpenAI is temporarily unavailable")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("FRESH-CODE")).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledTimes(2);
  });

  it("does not offer retry for a permanent start conflict", async () => {
    startAuthorization.mockRejectedValue(
      Object.assign(new Error("Provider account is archived"), {
        status: 409,
        retryable: false,
      })
    );

    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(await screen.findByText("Provider account is archived")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("starts SuperGrok device authorization from the provider picker", async () => {
    startAuthorization.mockResolvedValue({
      transactionId: "d".repeat(64),
      provider: "xai",
      operation: "create",
      userCode: "2K5A-5W2T",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=2K5A-5W2T",
      expiresAt: Date.now() + 60_000,
      expiresInMs: 60_000,
      pollIntervalMs: 5_000,
    });
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("region", { name: "xAI / SuperGrok" })).toBeInTheDocument();
    expect(screen.getByText("Team ChatGPT")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Connect SuperGrok subscription" }));

    expect(
      await screen.findByRole("heading", { name: "Connect your SuperGrok account" })
    ).toBeInTheDocument();
    expect(startAuthorization).toHaveBeenCalledWith("xai", {
      operation: "create",
      displayName: "SuperGrok account",
    });
    expect(screen.queryByLabelText("Refresh token")).not.toBeInTheDocument();
    expect(screen.getByText("2K5A-5W2T")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Device Authorization" })).toHaveAttribute(
      "href",
      "https://accounts.x.ai/oauth2/device?user_code=2K5A-5W2T"
    );
    expect(screen.getByText("Continue in xAI to finish approval.")).toBeInTheDocument();
  });

  it("keeps manual reconnect available for legacy xAI accounts without an identity", async () => {
    const legacyAccount = {
      ...account,
      id: "e".repeat(32),
      provider: "xai" as const,
      displayName: "Legacy SuperGrok",
      externalAccountId: null,
    };
    accountsResult = [legacyAccount];
    render(<ProviderAccountsSettings />);

    fireEvent.pointerDown(
      screen.getByRole("button", { name: "More actions for Legacy SuperGrok" }),
      { button: 0, ctrlKey: false }
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));
    expect(screen.getByRole("heading", { name: "Reconnect Legacy SuperGrok" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Refresh token"), { target: { value: "legacy-token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(reconnectAccount).toHaveBeenCalledWith(legacyAccount.id, {
        provider: "xai",
        refreshToken: "legacy-token",
      })
    );
    expect(startAuthorization).not.toHaveBeenCalled();
  });

  it("starts Claude through the authorization-code dialog from the provider picker", async () => {
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("region", { name: "Anthropic / Claude" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Connect Claude subscription" }));

    expect(
      await screen.findByRole("heading", { name: "Connect your Claude account" })
    ).toBeInTheDocument();
    expect(startAuthorizationCode).toHaveBeenCalledWith("anthropic", {
      operation: "create",
      displayName: "Claude account",
    });
    expect(startAuthorization).not.toHaveBeenCalled();
    const link = await screen.findByRole("link", { name: "Open Anthropic" });
    expect(link).toHaveAttribute("href", authorizationCodeStart.authorizationUrl);
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.getByLabelText("Authorization code")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Claude Code/);
  });

  it("connects a Claude setup token through the direct path", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect Claude subscription" }));
    fireEvent.click(await screen.findByRole("button", { name: "Paste a setup token instead" }));
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(connectAccount).toHaveBeenCalledWith({
        provider: "anthropic",
        displayName: "Claude account",
        setupToken: "sk-ant-oat01-token",
      })
    );
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith("Claude account connected");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your Claude account" })
      ).not.toBeInTheDocument()
    );
  });

  it("closes the setup token form once the connect succeeds even if the refresh fails", async () => {
    refresh.mockRejectedValueOnce(new Error("Failed to load provider accounts"));
    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect Claude subscription" }));
    fireEvent.click(await screen.findByRole("button", { name: "Paste a setup token instead" }));
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Connect your Claude account" })
      ).not.toBeInTheDocument()
    );
    expect(connectAccount).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("Claude account connected");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Saved, but the account list could not be refreshed. Reload the page to see it."
      )
    );
  });

  it("reconnects a Claude account with a setup token against the explicit account", async () => {
    accountsResult = [claudeAccount];
    startAuthorizationCode.mockResolvedValue({ ...authorizationCodeStart, operation: "reconnect" });
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team Claude" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Reconnect" }));

    expect(
      await screen.findByRole("heading", { name: "Reconnect Team Claude" })
    ).toBeInTheDocument();
    expect(screen.getByText(ANTHROPIC_CREDENTIAL_ROTATION_WARNING)).toBeInTheDocument();
    expect(startAuthorizationCode).toHaveBeenCalledWith("anthropic", {
      operation: "reconnect",
      providerAccountId: claudeAccount.id,
    });
    expect(await screen.findByRole("link", { name: "Open Anthropic" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Paste a setup token instead" }));
    expect(screen.queryByLabelText("Account name")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Setup token"), {
      target: { value: "sk-ant-oat01-rotated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(reconnectAccount).toHaveBeenCalledWith(claudeAccount.id, {
        provider: "anthropic",
        setupToken: "sk-ant-oat01-rotated",
      })
    );
  });

  it("hides Verify for Claude accounts and warns before disabling", async () => {
    accountsResult = [claudeAccount];
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team Claude" }), {
      button: 0,
      ctrlKey: false,
    });

    expect(await screen.findByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Verify" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Copy account ID" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Disable" }));

    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      ANTHROPIC_CREDENTIAL_ROTATION_WARNING
    );
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
    await waitFor(() => expect(runAction).toHaveBeenCalledWith(claudeAccount.id, "disable"));
  });

  it("keeps the changing countdown outside the live region", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Connect ChatGPT subscription" }));

    expect(await screen.findByText(/expires in/)).toBeInTheDocument();
    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion).toHaveTextContent(
      "Device authorization started. Waiting for authorization."
    );
    expect(liveRegion).not.toHaveTextContent("expires in");
  });

  it("shows no Default badge on accounts when a provider has no default account", () => {
    render(<ProviderAccountsSettings />);

    expect(screen.queryByLabelText("Automated authentication")).not.toBeInTheDocument();
    expect(screen.queryByText("Default")).not.toBeInTheDocument();
    expect(screen.getAllByTitle("OpenAI")).not.toHaveLength(0);
    expect(screen.getAllByTitle("Grok")).not.toHaveLength(0);
    expect(screen.getAllByTitle("Anthropic")).not.toHaveLength(0);
  });

  it("badges the default account in subscription mode", () => {
    defaultsResult = [
      {
        provider: "openai",
        providerAccountId: account.id,
        defaultApiKeyAccountId: null,
        createdBy: null,
        updatedBy: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    render(<ProviderAccountsSettings />);

    expect(screen.queryByLabelText("Automated authentication")).not.toBeInTheDocument();
    expect(screen.getByText("Default")).toBeInTheDocument();
    expect(
      screen.getByText(
        "The default connection is used by new sessions, automations and integrations."
      )
    ).toBeInTheDocument();
  });

  it("does not badge the account when the default connection is an API key", () => {
    modelProvidersResult = modelProvidersResult.map((status) =>
      status.id === "openai"
        ? {
            ...status,
            apiKey: { configured: true, keys: [storedKey(KEY_A, { isDefault: true })] },
          }
        : status
    );
    defaultsResult = [defaultRow(KEY_A, KEY_A)];
    render(<ProviderAccountsSettings />);

    expect(screen.getAllByText("Default")).toHaveLength(1);
    const key = within(
      screen.getByTestId(`api-key-status-openai-${KEY_A}`).parentElement!.parentElement!
    );
    expect(key.getByText("Default")).toBeInTheDocument();
  });

  it("shows identifying details, omitting parts that are null", () => {
    accountsResult = [
      {
        ...account,
        externalAccountId: "acct-abcdef3f9a",
        lastUsedAt: null,
        lastVerifiedAt: null,
      },
    ];
    render(<ProviderAccountsSettings />);

    expect(screen.getByText(/^Connected /)).toBeInTheDocument();
    expect(screen.queryByText(/last used/)).not.toBeInTheDocument();
    expect(screen.queryByText(/verified/)).not.toBeInTheDocument();
    expect(screen.getByText("acct …3f9a")).toHaveAttribute("title", "acct-abcdef3f9a");
    cleanup();

    accountsResult = [{ ...account, lastUsedAt: Date.now() - 1000, lastVerifiedAt: Date.now() }];
    render(<ProviderAccountsSettings />);
    expect(screen.getByText(/last used/)).toBeInTheDocument();
    expect(screen.getByText(/verified/)).toBeInTheDocument();
  });

  it("shows provider metadata and who connected the account", () => {
    accountsResult = [
      {
        ...account,
        createdAt: Date.UTC(2026, 11, 7, 12),
        createdByName: "Ada Lovelace",
        metadata: { email: "ada@example.com", organizationName: "Analytical", plan: "plus" },
      },
    ];
    render(<ProviderAccountsSettings />);

    expect(screen.getByText("ada@example.com")).toBeInTheDocument();
    expect(screen.getByText("Analytical")).toBeInTheDocument();
    expect(screen.getByText("plus")).toBeInTheDocument();
    expect(screen.getByText(/^Connected by Ada Lovelace · /)).toBeInTheDocument();
  });

  it("shows who added an API key and when", () => {
    modelProvidersResult = modelProvidersResult.map((status) =>
      status.id === "openai"
        ? {
            ...status,
            apiKey: {
              configured: true,
              keys: [
                storedKey(KEY_A, {
                  createdByName: "Ada Lovelace",
                  createdAt: Date.UTC(2026, 11, 7),
                }),
              ],
            },
          }
        : status
    );
    render(<ProviderAccountsSettings />);

    expect(screen.getByText(/^Added by Ada Lovelace · /)).toBeInTheDocument();
  });

  it("shows the provider display name only when there is no email", () => {
    accountsResult = [{ ...account, metadata: { email: "a@example.com", displayName: "Ada" } }];
    render(<ProviderAccountsSettings />);
    expect(screen.queryByText("Ada")).not.toBeInTheDocument();
    cleanup();

    accountsResult = [{ ...account, metadata: { displayName: "Ada" } }];
    render(<ProviderAccountsSettings />);
    expect(screen.getByText("Ada")).toBeInTheDocument();
  });

  it("renames an account inline: Enter saves, Escape cancels", async () => {
    render(<ProviderAccountsSettings />);

    fireEvent.click(screen.getByRole("button", { name: "Rename Team ChatGPT" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name for Team ChatGPT" }), {
      target: { value: "Ignored" },
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Name for Team ChatGPT" }), {
      key: "Escape",
    });
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(renameAccount).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Rename Team ChatGPT" }));
    const input = screen.getByRole("textbox", { name: "Name for Team ChatGPT" });
    fireEvent.change(input, { target: { value: " Renamed " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(renameAccount).toHaveBeenCalledWith(account.id, "Renamed"));
  });

  it("hides the rename control from read-only users", () => {
    allowedPermissions = new Set(["provider_accounts.read"]);
    render(<ProviderAccountsSettings />);
    expect(screen.queryByRole("button", { name: "Rename Team ChatGPT" })).toBeNull();
  });

  describe("API key connections", () => {
    function withKeys(...keys: ModelProviderApiKeyStatus[]) {
      modelProvidersResult = modelProvidersResult.map((status) =>
        status.id === "openai" ? { ...status, apiKey: { configured: true, keys } } : status
      );
    }
    const keyRow = (id: string) =>
      within(screen.getByTestId(`api-key-status-openai-${id}`).parentElement!.parentElement!);

    it("lists every key as its own connection row with its own actions", () => {
      withKeys(
        storedKey(KEY_A, { displayName: "Prod", isDefault: true }),
        storedKey(KEY_B, { displayName: "CI" })
      );
      defaultsResult = [defaultRow(account.id, KEY_A)];
      render(<ProviderAccountsSettings />);

      expect(screen.getByTestId(`api-key-status-openai-${KEY_A}`)).toHaveTextContent(
        "Prod · ••••1234"
      );
      expect(screen.getByTestId(`api-key-status-openai-${KEY_B}`)).toHaveTextContent(
        "CI · ••••1234"
      );
      expect(
        screen.getByRole("button", { name: 'Edit OpenAI API key "Prod"' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: 'Verify OpenAI API key "CI"' })
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: 'Remove OpenAI API key "CI"' })
      ).toBeInTheDocument();
      // The Add button stays available beside existing keys.
      expect(screen.getByRole("button", { name: "Add OpenAI API key" })).toBeInTheDocument();
    });

    it("badges only the default connection and marks the default API key when it matters", () => {
      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B, { displayName: "CI" }));
      defaultsResult = [defaultRow(account.id, KEY_A)];
      render(<ProviderAccountsSettings />);

      // The subscription account is the default connection; key A is the default API key.
      expect(screen.getAllByText("Default")).toHaveLength(1);
      expect(keyRow(KEY_A).getByText("Default API key")).toBeInTheDocument();
      expect(keyRow(KEY_B).queryByText("Default API key")).toBeNull();
    });

    it("shows the default API key marker only with two keys or a subscription default", () => {
      withKeys(storedKey(KEY_A, { isDefault: true }));
      defaultsResult = [defaultRow(KEY_A, KEY_A)];
      render(<ProviderAccountsSettings />);
      expect(keyRow(KEY_A).getByText("Default")).toBeInTheDocument();
      expect(screen.queryByText("Default API key")).toBeNull();
      cleanup();

      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B));
      defaultsResult = [defaultRow(KEY_A, KEY_A)];
      render(<ProviderAccountsSettings />);
      expect(keyRow(KEY_A).getByText("Default API key")).toBeInTheDocument();
    });

    it("makes a key the default connection", async () => {
      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B, { displayName: "CI" }));
      defaultsResult = [defaultRow(KEY_A, KEY_A)];
      render(<ProviderAccountsSettings />);
      expect(
        screen.queryByRole("button", { name: /Make OpenAI API key .API key.* default/ })
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: 'Make OpenAI API key "CI" default' }));
      await waitFor(() => expect(setDefault).toHaveBeenCalledWith("openai", KEY_B));
    });

    it("sets the default API key separately while a subscription account is the default", async () => {
      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B, { displayName: "CI" }));
      defaultsResult = [defaultRow(account.id, KEY_A)];
      render(<ProviderAccountsSettings />);
      fireEvent.click(
        screen.getByRole("button", { name: 'Make OpenAI API key "CI" the default API key' })
      );
      await waitFor(() => expect(setDefaultApiKey).toHaveBeenCalledWith("openai", KEY_B));
    });

    it("lets the account become the default connection again", async () => {
      withKeys(storedKey(KEY_A, { isDefault: true }));
      defaultsResult = [defaultRow(KEY_A, KEY_A)];
      render(<ProviderAccountsSettings />);
      fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
        button: 0,
        ctrlKey: false,
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Make default" }));
      await waitFor(() => expect(setDefault).toHaveBeenCalledWith("openai", account.id));
    });

    it("opens the edit dialog for the chosen key and removes by key id", async () => {
      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B, { displayName: "CI" }));
      defaultsResult = [defaultRow(KEY_A, KEY_A)];
      render(<ProviderAccountsSettings />);
      fireEvent.click(screen.getByRole("button", { name: 'Edit OpenAI API key "CI"' }));
      expect(screen.getByRole("dialog", { name: "Edit OpenAI API key" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      fireEvent.click(screen.getByRole("button", { name: 'Verify OpenAI API key "CI"' }));
      await waitFor(() => expect(verifyApiKey).toHaveBeenCalledWith("openai", { keyId: KEY_B }));

      fireEvent.click(screen.getByRole("button", { name: 'Remove OpenAI API key "CI"' }));
      fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
      await waitFor(() => expect(removeApiKey).toHaveBeenCalledWith("openai", KEY_B));
    });

    it("hides Make default from read-only users", () => {
      withKeys(storedKey(KEY_A, { isDefault: true }), storedKey(KEY_B));
      defaultsResult = [defaultRow(account.id, KEY_A)];
      allowedPermissions = new Set(["provider_accounts.read"]);
      render(<ProviderAccountsSettings />);
      expect(screen.queryByRole("button", { name: /Make OpenAI API key/ })).toBeNull();
    });
  });

  it("sets the provider default from the account row", async () => {
    render(<ProviderAccountsSettings />);

    expect(screen.queryByRole("combobox", { name: "Default account" })).not.toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Make default" }));

    await waitFor(() => {
      expect(setDefault).toHaveBeenCalledWith("openai", account.id);
    });
  });

  it("locks every account mutation while an operation is in flight", async () => {
    let finishAction!: () => void;
    runAction.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishAction = resolve;
        })
    );
    accountsResult = [account, { ...account, id: "c".repeat(32), displayName: "Backup ChatGPT" }];
    defaultsResult = [
      {
        provider: "openai",
        providerAccountId: account.id,
        defaultApiKeyAccountId: null,
        createdBy: null,
        updatedBy: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    render(<ProviderAccountsSettings />);

    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Verify" }));

    expect(screen.getByRole("button", { name: "Connect ChatGPT subscription" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "More actions for Backup ChatGPT" })).toBeDisabled();
    expect(runAction).toHaveBeenCalledTimes(1);

    await act(async () => finishAction());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Connect ChatGPT subscription" })).toBeEnabled()
    );
  });

  it("shows primary actions only for accounts needing intervention", async () => {
    render(<ProviderAccountsSettings />);

    expect(screen.queryByText(account.externalAccountId)).not.toBeInTheDocument();
    expect(screen.queryByText(/last used|verified/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Archive" })).not.toBeInTheDocument();

    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });

    expect(await screen.findByRole("menuitem", { name: "Make default" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Verify" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Disable" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy account ID" }));
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(account.externalAccountId)
    );
  });

  it("surfaces reconnect only as the primary action when an account needs attention", async () => {
    accountsResult = [{ ...account, status: "reconnect_required" }];
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("button", { name: "Reconnect" })).toBeInTheDocument();
    expect(
      screen.getByText("This account cannot start new sessions until it is reconnected.")
    ).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByRole("menuitem", { name: "Archive" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Reconnect" })).not.toBeInTheDocument();
  });

  it("surfaces enable as the primary action when an account is disabled", async () => {
    accountsResult = [{ ...account, status: "disabled" }];
    render(<ProviderAccountsSettings />);

    expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
    expect(
      screen.getByText("This account is disabled and is not available for new sessions.")
    ).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByRole("menuitem", { name: "Reconnect" })).toBeInTheDocument();
  });

  it("confirms disable and runs the lifecycle action", async () => {
    render(<ProviderAccountsSettings />);
    fireEvent.pointerDown(screen.getByRole("button", { name: "More actions for Team ChatGPT" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Disable" }));
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));

    await waitFor(() => {
      expect(runAction).toHaveBeenCalledWith(account.id, "disable");
    });
  });

  describe("provider cards", () => {
    it("renders one card per provider with only the methods it supports", () => {
      modelProvidersResult = [
        ...modelProvidersResult,
        { id: "deepseek", subscription: null, apiKey: { configured: false } },
      ];
      render(<ProviderAccountsSettings />);

      const openai = within(screen.getByRole("region", { name: "OpenAI / ChatGPT" }));
      expect(openai.getByRole("heading", { name: "OpenAI / ChatGPT" })).toBeInTheDocument();
      expect(openai.queryByRole("heading", { name: "Subscription" })).not.toBeInTheDocument();
      expect(openai.queryByRole("heading", { name: "API key" })).not.toBeInTheDocument();
      expect(openai.getByText("Team ChatGPT")).toBeInTheDocument();
      expect(
        openai.getByRole("button", { name: "Connect ChatGPT subscription" })
      ).toHaveTextContent("Connect ChatGPT subscription");
      expect(openai.getByRole("button", { name: "Add OpenAI API key" })).toHaveTextContent(
        "Add OpenAI API key"
      );
      expect(openai.getByRole("link", { name: /^API keys/ })).toHaveAttribute(
        "href",
        "https://platform.openai.com/api-keys"
      );
      expect(openai.getByRole("link", { name: /^Manage subscription/ })).toHaveAttribute(
        "href",
        "https://chatgpt.com/#settings/Account"
      );
      expect(openai.getByRole("link", { name: /^API keys/ })).toHaveAttribute("target", "_blank");
      expect(openai.getByRole("link", { name: /^API keys/ })).toHaveAttribute(
        "rel",
        "noopener noreferrer"
      );
      expect(openai.getByText("Connected")).toBeInTheDocument();
      expect(openai.getByText("API key works with OpenCode, Codex")).toBeInTheDocument();
      expect(openai.getByText("Subscription works with OpenCode, Codex")).toBeInTheDocument();

      const deepseek = within(screen.getByRole("region", { name: "DeepSeek" }));
      expect(deepseek.queryByRole("button", { name: /subscription$/ })).not.toBeInTheDocument();
      expect(deepseek.getByRole("button", { name: "Add DeepSeek API key" })).toBeInTheDocument();
      expect(deepseek.getByText("Not connected")).toBeInTheDocument();
      expect(deepseek.getByText("API key works with OpenCode")).toBeInTheDocument();
      expect(deepseek.queryByText(/^Subscription works with/)).not.toBeInTheDocument();
    });

    it("shows the provider-style fingerprint when the server sends a hint", () => {
      modelProvidersResult = [
        {
          id: "anthropic",
          subscription: { connected: false, accounts: 0 },
          apiKey: {
            configured: true,
            keys: [
              storedKey(KEY_A, {
                isDefault: true,
                fields: {
                  ANTHROPIC_API_KEY: {
                    kind: "secret",
                    set: true,
                    last4: "uQAA",
                    hint: "sk-ant-svc-1YB...uQAA",
                  },
                },
              }),
            ],
          },
        },
      ];
      render(<ProviderAccountsSettings />);

      expect(screen.getByTestId(`api-key-status-anthropic-${KEY_A}`)).toHaveTextContent(
        "API key · sk-ant-svc-1YB...uQAA"
      );
    });

    it("shows a service account by its derived name and key id, with no tail fingerprint", () => {
      modelProvidersResult = [
        {
          id: "google-vertex",
          subscription: null,
          apiKey: {
            configured: true,
            keys: [
              {
                ...storedKey(KEY_A, { isDefault: true }),
                displayName: "vertex-runner@my-proj",
                fields: {
                  serviceAccountJson: {
                    kind: "secret",
                    set: true,
                    keyId: "1a2b3c4d",
                    projectId: "my-proj-123",
                  },
                },
              },
            ],
          },
        },
      ];
      render(<ProviderAccountsSettings />);

      const row = screen.getByTestId(`api-key-status-google-vertex-${KEY_A}`);
      expect(row).toHaveTextContent("vertex-runner@my-proj · key 1a2b3c4d");
      expect(row).not.toHaveTextContent("••••");
      expect(
        within(row.parentElement!.parentElement!)
          .getByRole("link", { name: /service accounts/i })
          .getAttribute("href")
      ).toBe("https://console.cloud.google.com/iam-admin/serviceaccounts?project=my-proj-123");
    });

    it("renames the API key inline and shows its custom name", async () => {
      renameApiKey.mockResolvedValue(undefined);
      modelProvidersResult = [
        {
          id: "deepseek",
          subscription: null,
          apiKey: {
            configured: true,
            keys: [
              storedKey(KEY_A, {
                displayName: "Team key",
                isDefault: true,
                fields: { DEEPSEEK_API_KEY: { kind: "secret", set: true, last4: "1234" } },
              }),
            ],
          },
        },
      ];
      render(<ProviderAccountsSettings />);

      expect(screen.getByTestId(`api-key-status-deepseek-${KEY_A}`)).toHaveTextContent(
        "Team key · ••••1234"
      );
      fireEvent.click(screen.getByRole("button", { name: "Rename Team key" }));
      const input = screen.getByLabelText("Name for Team key");
      fireEvent.change(input, { target: { value: " Prod key " } });
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(renameApiKey).toHaveBeenCalledWith("deepseek", KEY_A, "Prod key"));
    });

    it("shows the configured status with the last four characters and key actions", async () => {
      modelProvidersResult = [
        {
          id: "deepseek",
          subscription: null,
          apiKey: {
            configured: true,
            keys: [
              storedKey(KEY_A, {
                isDefault: true,
                fields: { DEEPSEEK_API_KEY: { kind: "secret", set: true, last4: "1234" } },
              }),
            ],
          },
        },
      ];
      render(<ProviderAccountsSettings />);

      expect(screen.getByTestId(`api-key-status-deepseek-${KEY_A}`)).toHaveTextContent(
        "API key · ••••1234"
      );
      // Adding another key stays available beside the stored one.
      expect(screen.getByRole("button", { name: "Add DeepSeek API key" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Edit DeepSeek API key" })).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Verify DeepSeek API key" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("DeepSeek API key verified"));
      expect(verifyApiKey).toHaveBeenCalledWith("deepseek", { keyId: KEY_A });

      fireEvent.click(screen.getByRole("button", { name: "Remove DeepSeek API key" }));
      fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
      await waitFor(() => expect(removeApiKey).toHaveBeenCalledWith("deepseek", KEY_A));
      expect(refreshStatuses).toHaveBeenCalled();
    });

    it("reports a failed verification", async () => {
      verifyApiKey.mockResolvedValue({ ok: false, error: "invalid key" });
      modelProvidersResult = [
        {
          id: "deepseek",
          subscription: null,
          apiKey: { configured: true, keys: [storedKey(KEY_A, { isDefault: true })] },
        },
      ];
      render(<ProviderAccountsSettings />);

      fireEvent.click(screen.getByRole("button", { name: "Verify DeepSeek API key" }));
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          "DeepSeek API key verification failed: invalid key"
        )
      );
    });

    it("opens the connect dialog and hides key actions from read-only users", () => {
      render(<ProviderAccountsSettings />);
      fireEvent.click(screen.getByRole("button", { name: "Add OpenAI API key" }));
      expect(screen.getByRole("dialog", { name: "Connect OpenAI API key" })).toBeInTheDocument();
      cleanup();

      allowedPermissions = new Set(["provider_accounts.read"]);
      render(<ProviderAccountsSettings />);
      expect(screen.getByText("Team ChatGPT")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /API key$/ })).not.toBeInTheDocument();
    });
  });

  describe("Google Vertex AI", () => {
    const vertexAccount = {
      ...account,
      id: "c".repeat(32),
      provider: "google-vertex" as const,
      displayName: "Application Default Credentials",
      externalAccountId: null,
      config: { project: "my-proj", location: "us-east5", labels: { team: "core" } },
    };

    function withVertex(connected: boolean) {
      providers.push({
        provider: "google-vertex" as never,
        displayName: "Google Vertex AI",
        subscriptionName: "Google Vertex AI keyless access",
      });
      modelProvidersResult = [
        ...modelProvidersResult,
        {
          id: "google-vertex",
          subscription: { connected, accounts: connected ? 1 : 0 },
          apiKey: { configured: false },
        },
      ];
      accountsResult = connected ? [account, vertexAccount] : [account];
    }
    afterEach(() => {
      const index = providers.findIndex((item) => item.provider === ("google-vertex" as never));
      if (index >= 0) providers.splice(index, 1);
    });

    it("names the credential a service account and offers the keyless option", () => {
      withVertex(false);
      render(<ProviderAccountsSettings />);

      const card = within(screen.getByRole("region", { name: "Google Vertex AI" }));
      expect(
        card.getByRole("button", { name: "Add Google Vertex AI service account" })
      ).toHaveTextContent("Add Google Vertex AI service account");
      expect(
        card.getByRole("button", { name: "Use Application Default Credentials" })
      ).toBeInTheDocument();
      expect(card.getByText("Service account works with OpenCode")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add Google Vertex AI API key" })).toBeNull();
      // Other providers keep "API key".
      expect(screen.getByRole("button", { name: "Add OpenAI API key" })).toBeInTheDocument();
    });

    it("shows a connected keyless account with no warning and no verify action", () => {
      withVertex(true);
      render(<ProviderAccountsSettings />);

      const card = within(screen.getByRole("region", { name: "Google Vertex AI" }));
      expect(card.getByText("Application Default Credentials")).toBeInTheDocument();
      expect(card.getByText("Ready")).toBeInTheDocument();
      expect(card.getByText("Connected")).toBeInTheDocument();
      expect(card.getByText("project my-proj")).toBeInTheDocument();
      expect(card.queryByText(/cannot be verified|not verifiable|managed outside/i)).toBeNull();
      expect(card.queryByRole("alert")).toBeNull();
      expect(card.queryByRole("status")).toBeNull();
    });

    it("archives the keyless account without offering Verify or a token-expiry warning", async () => {
      archiveAccount.mockResolvedValue(undefined);
      withVertex(true);
      render(<ProviderAccountsSettings />);

      fireEvent.pointerDown(
        screen.getByRole("button", { name: "More actions for Application Default Credentials" }),
        { button: 0, ctrlKey: false }
      );
      expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Verify" })).toBeNull();
      fireEvent.click(screen.getByRole("menuitem", { name: "Archive" }));

      const confirm = within(await screen.findByRole("alertdialog"));
      expect(confirm.queryByText(/retain issued access/)).toBeNull();
      fireEvent.click(confirm.getByRole("button", { name: "Archive" }));
      await waitFor(() => expect(archiveAccount).toHaveBeenCalledWith(vertexAccount.id));
    });

    it("labels the keyless edit as enabling when the account is disabled", async () => {
      withVertex(true);
      accountsResult = [account, { ...vertexAccount, status: "disabled" as const }];
      render(<ProviderAccountsSettings />);

      fireEvent.pointerDown(
        screen.getByRole("button", { name: "More actions for Application Default Credentials" }),
        { button: 0, ctrlKey: false }
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit and enable" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByRole("button", { name: "Save and enable" })).toBeInTheDocument();
    });

    it("edits the keyless account through the configure dialog and reconnects it", async () => {
      withVertex(true);
      render(<ProviderAccountsSettings />);

      fireEvent.pointerDown(
        screen.getByRole("button", { name: "More actions for Application Default Credentials" }),
        { button: 0, ctrlKey: false }
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));

      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByLabelText("Project ID")).toHaveValue("my-proj");
      fireEvent.change(dialog.getByLabelText("Project ID"), { target: { value: "other" } });
      fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));

      await waitFor(() => expect(reconnectAccount).toHaveBeenCalled());
      expect(reconnectAccount).toHaveBeenCalledWith(vertexAccount.id, {
        provider: "google-vertex",
        fields: { project: "other", location: "us-east5", labels: { team: "core" } },
      });
    });
  });

  describe("Amazon Bedrock", () => {
    const bedrockAccount = {
      ...account,
      id: "e".repeat(32),
      provider: "amazon-bedrock" as const,
      displayName: "AWS default credentials",
      externalAccountId: null,
      config: { region: "eu-west-1" },
    };

    function withBedrock(connected: boolean) {
      providers.push({
        provider: "amazon-bedrock" as never,
        displayName: "Amazon Bedrock",
        subscriptionName: "AWS default credentials",
      });
      modelProvidersResult = [
        ...modelProvidersResult,
        {
          id: "amazon-bedrock",
          subscription: { connected, accounts: connected ? 1 : 0 },
          apiKey: { configured: false },
        },
      ];
      accountsResult = connected ? [account, bedrockAccount] : [account];
    }
    afterEach(() => {
      const index = providers.findIndex((item) => item.provider === ("amazon-bedrock" as never));
      if (index >= 0) providers.splice(index, 1);
    });

    it("offers an API key and the keyless option", () => {
      withBedrock(false);
      render(<ProviderAccountsSettings />);

      const card = within(screen.getByRole("region", { name: "Amazon Bedrock" }));
      expect(card.getByRole("button", { name: "Add Amazon Bedrock API key" })).toBeInTheDocument();
      expect(card.getByRole("button", { name: "Use AWS default credentials" })).toBeInTheDocument();
    });

    it("shows a connected keyless account without warnings and edits its region", async () => {
      withBedrock(true);
      render(<ProviderAccountsSettings />);

      const card = within(screen.getByRole("region", { name: "Amazon Bedrock" }));
      expect(card.getByText("AWS default credentials")).toBeInTheDocument();
      expect(card.queryByText(/cannot be verified|not verifiable|managed outside/i)).toBeNull();
      expect(card.queryByRole("alert")).toBeNull();

      fireEvent.pointerDown(
        screen.getByRole("button", { name: "More actions for AWS default credentials" }),
        { button: 0, ctrlKey: false }
      );
      expect(screen.queryByRole("menuitem", { name: "Verify" })).toBeNull();
      fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByRole("combobox", { name: "AWS region" })).toHaveTextContent("eu-west-1");
      fireEvent.click(dialog.getByRole("button", { name: "Save changes" }));

      await waitFor(() => expect(reconnectAccount).toHaveBeenCalled());
      expect(reconnectAccount).toHaveBeenCalledWith(bedrockAccount.id, {
        provider: "amazon-bedrock",
        fields: { region: "eu-west-1" },
      });
    });
  });
});
