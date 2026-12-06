// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderAuthControls, apiKeyLabel } from "./provider-auth-controls";

expect.extend(matchers);
afterEach(cleanup);

const KEY_A = "1".repeat(32);
const KEY_B = "2".repeat(32);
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

describe("ProviderAuthControls menu", () => {
  it("moves provider choices into a compact menu", async () => {
    const onChange = vi.fn();
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={onChange}
      />
    );

    const trigger = screen.getByRole("button", {
      name: "OpenAI authentication options, Team ChatGPT",
    });
    expect(trigger).toHaveAttribute("title", "OpenAI authentication");
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });

    expect(await screen.findByText("Session options")).toBeInTheDocument();
    const authenticationMenu = screen.getByRole("menuitem", { name: "OpenAI authentication" });
    authenticationMenu.focus();
    fireEvent.keyDown(authenticationMenu, { key: "ArrowRight" });

    expect(await screen.findByRole("menuitemradio", { name: "Team ChatGPT" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
    expect(screen.queryByText(/acct_public/)).not.toBeInTheDocument();
    // One entry per connection: no separate "Use default" row; the default is marked.
    expect(screen.queryByText(/Use default/)).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(2);

    fireEvent.click(screen.getByRole("menuitemradio", { name: "API key · Default" }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(undefined));
  });

  it("uses the Grok logo for xAI authentication", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="xai"
        accounts={[{ ...account, provider: "xai", displayName: "SuperGrok" }]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "xAI authentication options, SuperGrok",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("Grok")).toBeInTheDocument();
  });

  it("keeps the effective default in the compact trigger's accessible label", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        defaultValue={{
          provider: "openai",
          providerAccountId: account.id,
          defaultApiKeyAccountId: null,
          createdBy: null,
          updatedBy: null,
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "OpenAI authentication options, Team ChatGPT · Default",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
  });

  it("identifies an unavailable default account in the compact trigger's accessible label", () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[{ ...account, status: "reconnect_required" }]}
        defaultValue={{
          provider: "openai",
          providerAccountId: account.id,
          defaultApiKeyAccountId: null,
          createdBy: null,
          updatedBy: null,
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(
      screen.getByRole("button", {
        name: "OpenAI authentication options, Unavailable account · Default",
      })
    ).toBeInTheDocument();
    expect(screen.getByTitle("OpenAI")).toBeInTheDocument();
  });

  it("shows an API key that is the default connection as the default", () => {
    render(
      <ProviderAuthControls
        provider="openai"
        accounts={[account]}
        apiKey={{
          configured: true,
          keys: [
            {
              id: KEY_A,
              displayName: "API key",
              isDefault: true,
              fields: { OPENAI_API_KEY: { kind: "secret", set: true, last4: "1234" } },
            },
          ],
        }}
        defaultValue={{
          provider: "openai",
          providerAccountId: KEY_A,
          defaultApiKeyAccountId: KEY_A,
          createdBy: null,
          updatedBy: null,
          createdAt: 1,
          updatedAt: 1,
        }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("API key (••••1234) · Default");
    expect(screen.queryByText(/Team ChatGPT/)).toBeNull();
  });

  it("labels an unavailable account in the standard selector", () => {
    render(
      <ProviderAuthControls
        provider="openai"
        accounts={[]}
        value={{ mode: "provider_account", accountId: account.id }}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Unavailable account");
  });

  it("disables both control variants while the owning form is locked", () => {
    const { rerender } = render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        disabled
        onChange={vi.fn()}
      />
    );
    expect(
      screen.getByRole("button", { name: "OpenAI authentication options, API key · Default" })
    ).toBeDisabled();

    rerender(
      <ProviderAuthControls provider="openai" accounts={[account]} disabled onChange={vi.fn()} />
    );
    expect(screen.getByRole("combobox")).toBeDisabled();
  });

  it("blocks an already-open menu when the owning form becomes locked", async () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        onChange={onChange}
      />
    );
    const trigger = screen.getByRole("button", {
      name: "OpenAI authentication options, API key · Default",
    });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const authenticationMenu = await screen.findByRole("menuitem", {
      name: "OpenAI authentication",
    });
    authenticationMenu.focus();
    fireEvent.keyDown(authenticationMenu, { key: "ArrowRight" });
    const noAccount = await screen.findByRole("menuitemradio", { name: "API key · Default" });

    rerender(
      <ProviderAuthControls
        variant="menu"
        provider="openai"
        accounts={[account]}
        disabled
        onChange={onChange}
      />
    );

    expect(noAccount).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(noAccount);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("ProviderAuthControls harness capabilities", () => {
  const anthropicAccount = {
    ...account,
    id: "b".repeat(32),
    provider: "anthropic" as const,
    displayName: "My Claude account",
  };
  const keyFields = {
    ANTHROPIC_API_KEY: {
      kind: "secret" as const,
      set: true,
      last4: "uQAA",
      hint: "sk-ant-svc-1YB...uQAA",
    },
  };
  const keyStatus = {
    configured: true,
    keys: [{ id: KEY_A, displayName: "API key", isDefault: true, fields: keyFields }],
  };
  const accountDefault = {
    provider: "anthropic" as const,
    providerAccountId: anthropicAccount.id,
    defaultApiKeyAccountId: KEY_A,
    createdBy: null,
    updatedBy: null,
    createdAt: 1,
    updatedAt: 1,
  };

  it("lists accounts disabled with a reason and labels the API key with its fingerprint", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="opencode"
        accounts={[anthropicAccount]}
        apiKey={keyStatus}
        defaultValue={accountDefault}
        onChange={vi.fn()}
      />
    );

    const trigger = screen.getByRole("combobox");
    expect(trigger).toHaveTextContent("API key (sk-ant-svc-1YB...uQAA) · Default");
    expect(trigger).not.toHaveTextContent("No account");
    expect(
      screen.getByText(
        "OpenCode runs Anthropic on its API key; connected accounts need Claude Agent."
      )
    ).toBeInTheDocument();

    fireEvent.click(trigger);
    const subscription = screen.getByRole("option", {
      name: "My Claude account (needs Claude Agent)",
    });
    expect(subscription).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("option", { name: "API key (sk-ant-svc-1YB...uQAA) · Default" })
    ).not.toHaveAttribute("aria-disabled", "true");
  });

  it("uses the API key's custom name", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="opencode"
        accounts={[]}
        apiKey={{
          configured: true,
          keys: [{ id: KEY_A, displayName: "Team key", isDefault: true, fields: keyFields }],
        }}
        value={{ mode: "api_key" }}
        onChange={vi.fn()}
      />
    );
    expect(screen.getByRole("combobox")).toHaveTextContent("Team key (sk-ant-svc-1YB...uQAA)");
  });

  it("keeps the account selectable under a harness that can use it", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        accounts={[anthropicAccount]}
        apiKey={keyStatus}
        defaultValue={accountDefault}
        onChange={vi.fn()}
      />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("My Claude account · Default");
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("option", { name: "My Claude account · Default" })).not.toHaveAttribute(
      "aria-disabled",
      "true"
    );
  });

  it("disables a missing API key but keeps a saved selection of it visible", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        accounts={[anthropicAccount]}
        apiKey={{ configured: false }}
        defaultValue={accountDefault}
        onChange={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getByRole("option", { name: "API key (not connected)" })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    cleanup();

    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        accounts={[anthropicAccount]}
        apiKey={{ configured: false }}
        defaultValue={accountDefault}
        value={{ mode: "api_key" }}
        onChange={vi.fn()}
      />
    );
    expect(screen.getByRole("combobox")).toHaveTextContent("API key (not connected)");
  });

  it("leaves out connections the harness cannot use with hideUnusable", () => {
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="opencode"
        hideUnusable
        accounts={[anthropicAccount]}
        apiKey={keyStatus}
        defaultValue={accountDefault}
        onChange={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("combobox"));
    expect(
      screen.queryByRole("option", { name: "My Claude account (needs Claude Agent)" })
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    cleanup();

    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        hideUnusable
        accounts={[anthropicAccount]}
        apiKey={{ configured: false }}
        defaultValue={accountDefault}
        onChange={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.queryByRole("option", { name: /API key/ })).not.toBeInTheDocument();
    cleanup();

    // A saved selection that is no longer usable stays visible.
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        hideUnusable
        accounts={[anthropicAccount]}
        apiKey={{ configured: false }}
        defaultValue={accountDefault}
        value={{ mode: "api_key" }}
        onChange={vi.fn()}
      />
    );
    expect(screen.getByRole("combobox")).toHaveTextContent("API key (not connected)");
  });

  it("explains in the menu when only the API key is usable", async () => {
    render(
      <ProviderAuthControls
        variant="menu"
        provider="anthropic"
        harness="opencode"
        accounts={[anthropicAccount]}
        apiKey={keyStatus}
        onChange={vi.fn()}
      />
    );
    fireEvent.pointerDown(
      screen.getByRole("button", { name: /Anthropic authentication options/ }),
      { button: 0, ctrlKey: false }
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: /authentication/ }));
    expect(await screen.findByText(/only the API key can be used here/)).toBeInTheDocument();
    expect(
      screen.getByRole("menuitemradio", { name: "My Claude account (needs Claude Agent)" })
    ).toHaveAttribute("aria-disabled", "true");
    expect(
      screen.getByRole("menuitemradio", { name: "API key (sk-ant-svc-1YB...uQAA) · Default" })
    ).toBeInTheDocument();
  });

  it("marks only the default connection and emits undefined when it is chosen", () => {
    const onChange = vi.fn();
    render(
      <ProviderAuthControls
        provider="anthropic"
        harness="claude"
        accounts={[anthropicAccount]}
        apiKey={keyStatus}
        defaultValue={accountDefault}
        value={{ mode: "api_key" }}
        onChange={onChange}
      />
    );
    fireEvent.click(screen.getByRole("combobox"));
    expect(screen.getAllByRole("option")).toHaveLength(2);
    expect(screen.getAllByText(/· Default/)).toHaveLength(1);
    fireEvent.click(screen.getByRole("option", { name: "My Claude account · Default" }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  describe("with several API keys", () => {
    const twoKeys = {
      configured: true,
      keys: [
        { id: KEY_A, displayName: "Prod", isDefault: true, fields: keyFields },
        {
          id: KEY_B,
          displayName: "CI",
          isDefault: false,
          fields: { ANTHROPIC_API_KEY: { kind: "secret" as const, set: true, last4: "wxyz" } },
        },
      ],
    };

    it("lists each key once with its name and fingerprint and marks the default", () => {
      render(
        <ProviderAuthControls
          provider="anthropic"
          harness="claude"
          accounts={[anthropicAccount]}
          apiKey={twoKeys}
          defaultValue={accountDefault}
          onChange={vi.fn()}
        />
      );
      fireEvent.click(screen.getByRole("combobox"));
      expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
        "My Claude account · Default",
        "Prod (sk-ant-svc-1YB...uQAA)",
        "CI (••••wxyz)",
      ]);
    });

    it("emits the chosen key id", () => {
      const onChange = vi.fn();
      render(
        <ProviderAuthControls
          provider="anthropic"
          harness="claude"
          accounts={[anthropicAccount]}
          apiKey={twoKeys}
          defaultValue={accountDefault}
          onChange={onChange}
        />
      );
      fireEvent.click(screen.getByRole("combobox"));
      fireEvent.click(screen.getByRole("option", { name: "CI (••••wxyz)" }));
      expect(onChange).toHaveBeenCalledWith({ mode: "api_key", accountId: KEY_B });
    });

    it("follows the default key when the harness cannot use the default account", () => {
      render(
        <ProviderAuthControls
          provider="anthropic"
          harness="opencode"
          accounts={[anthropicAccount]}
          apiKey={twoKeys}
          defaultValue={accountDefault}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByRole("combobox")).toHaveTextContent(
        "Prod (sk-ant-svc-1YB...uQAA) · Default"
      );
    });

    it("keeps a pinned key that was removed visible but disabled", () => {
      render(
        <ProviderAuthControls
          provider="anthropic"
          harness="claude"
          accounts={[]}
          apiKey={twoKeys}
          value={{ mode: "api_key", accountId: "9".repeat(32) }}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByRole("combobox")).toHaveTextContent("Unavailable API key");
      fireEvent.click(screen.getByRole("combobox"));
      expect(screen.getByRole("option", { name: "Unavailable API key" })).toHaveAttribute(
        "aria-disabled",
        "true"
      );
    });
  });
});

describe("ProviderAuthControls credential noun", () => {
  const vertexAccount = {
    ...account,
    id: "c".repeat(32),
    provider: "google-vertex" as const,
    displayName: "Application Default Credentials",
    externalAccountId: null,
  };

  it("labels Vertex's stored credential a service account and keeps keyless pinnable", async () => {
    const onChange = vi.fn();
    render(
      <ProviderAuthControls
        variant="menu"
        provider="google-vertex"
        accounts={[vertexAccount]}
        value={undefined}
        onChange={onChange}
      />
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: /authentication options/ }), {
      button: 0,
      ctrlKey: false,
    });
    const submenu = await screen.findByRole("menuitem", {
      name: "Google Vertex AI authentication",
    });
    submenu.focus();
    fireEvent.keyDown(submenu, { key: "ArrowRight" });

    expect(
      await screen.findByRole("menuitemradio", { name: "Service account · Default" })
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Application Default Credentials" }));
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith({
        mode: "provider_account",
        accountId: vertexAccount.id,
      })
    );
    expect(screen.queryByText(/API key/)).toBeNull();
  });
});

describe("apiKeyLabel", () => {
  it("shows a service account by name and key id", () => {
    expect(
      apiKeyLabel("google-vertex", {
        displayName: "vertex-runner@my-proj",
        fields: { serviceAccountJson: { kind: "secret", set: true, keyId: "1a2b3c4d" } },
      })
    ).toBe("vertex-runner@my-proj (key 1a2b3c4d)");
  });

  it("keeps the last-4 fingerprint for other providers", () => {
    expect(
      apiKeyLabel("anthropic", {
        displayName: "API key",
        fields: { ANTHROPIC_API_KEY: { kind: "secret", set: true, last4: "wxyz" } },
      })
    ).toBe("API key (••••wxyz)");
  });
});
