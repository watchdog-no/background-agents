import { describe, expect, it } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import type { ModelProviderAccount } from "@open-inspect/shared/types/provider-accounts";
import {
  apiKeyStatusFor,
  harnessesWithCredentials,
  usableCredentialCount,
} from "./provider-credentials";

const status = (
  id: ModelProviderConnectionStatus["id"],
  accounts: number,
  keyConfigured: boolean
): ModelProviderConnectionStatus => ({
  id,
  subscription: { connected: accounts > 0, accounts },
  apiKey: { configured: keyConfigured },
});

const account = (provider: "anthropic" | "openai"): ModelProviderAccount => ({
  id: "a".repeat(32),
  provider,
  displayName: "Account",
  externalAccountId: null,
  status: "active",
  createdBy: null,
  updatedBy: null,
  lastVerifiedAt: null,
  lastUsedAt: null,
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
});

describe("provider credentials", () => {
  it("treats empty statuses as unknown", () => {
    expect(apiKeyStatusFor([], "anthropic")).toBeUndefined();
    expect(usableCredentialCount("claude", "anthropic", [], [])).toBeUndefined();
    expect(harnessesWithCredentials([], [])).toBeUndefined();
  });

  it("counts only the connections the harness can use", () => {
    const providers = [status("anthropic", 1, true)];
    const accounts = [account("anthropic")];
    expect(usableCredentialCount("claude", "anthropic", providers, accounts)).toBe(2);
    expect(usableCredentialCount("opencode", "anthropic", providers, accounts)).toBe(1);
  });

  it("counts every stored API key as its own connection", () => {
    const key = (id: string) => ({
      id,
      displayName: id,
      isDefault: false,
      fields: {},
    });
    const providers: ModelProviderConnectionStatus[] = [
      {
        id: "anthropic",
        subscription: { connected: true, accounts: 1 },
        apiKey: { configured: true, keys: [key("a"), key("b"), key("c")] },
      },
    ];
    expect(usableCredentialCount("claude", "anthropic", providers, [account("anthropic")])).toBe(4);
    expect(usableCredentialCount("opencode", "anthropic", providers, [account("anthropic")])).toBe(
      3
    );
  });

  it("lists harnesses served by some connected credential", () => {
    expect(
      harnessesWithCredentials([status("anthropic", 0, true), status("openai", 0, false)], [])
    ).toEqual(["opencode", "claude"]);
    expect(
      harnessesWithCredentials(
        [status("anthropic", 1, false), status("openai", 0, false)],
        [account("anthropic")]
      )
    ).toEqual(["claude"]);
    expect(harnessesWithCredentials([status("anthropic", 0, false)], [])).toEqual([]);
  });
});

describe("usableCredentialCount unreadable keys", () => {
  it("does not count unreadable keys", () => {
    const providers: ModelProviderConnectionStatus[] = [
      {
        id: "openai",
        subscription: null,
        apiKey: {
          configured: true,
          keys: [
            { id: "k1", displayName: "a", isDefault: true, fields: {} },
            { id: "k2", displayName: "b", isDefault: false, fields: {}, unreadable: true },
          ],
        },
      },
    ];
    expect(usableCredentialCount("opencode", "openai", providers, [])).toBe(1);
  });
});
