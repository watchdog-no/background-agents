import { describe, expect, it, vi } from "vitest";
import {
  ProviderAccountSelectionPolicy,
  ProviderAccountSelectionPolicyError,
} from "./selection-policy";

const KEY_ID = "4".repeat(32);

function policy(keys: string[]) {
  const apiKeys = {
    exists: vi.fn(async (_provider: string, id: string) => keys.includes(id)),
    hasAny: vi.fn(async () => keys.length > 0),
  };
  const accounts = { getById: vi.fn(async () => null) };
  return {
    apiKeys,
    accounts,
    policy: new ProviderAccountSelectionPolicy(accounts, { get: () => ({}) }, apiKeys),
  };
}

describe("ProviderAccountSelectionPolicy.validateConnection", () => {
  it("accepts an active key for a pin or a default", async () => {
    const { policy: subject } = policy([KEY_ID]);
    await expect(
      subject.validateConnection({ provider: "openai" }, KEY_ID, {
        source: "Selected",
        kind: "api_key",
      })
    ).resolves.toEqual({ kind: "api_key" });
    await expect(
      subject.validateConnection({ provider: "openai", harness: "codex" }, KEY_ID, {
        source: "Default",
      })
    ).resolves.toEqual({ kind: "api_key" });
  });

  it("refuses a deleted key by name, as a missing account is refused", async () => {
    const { policy: subject } = policy([]);
    const refusal = await subject
      .validateConnection({ provider: "openai" }, KEY_ID, { source: "Selected", kind: "api_key" })
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect(refusal).toMatchObject({
      message: "Selected openai API key was not found",
      status: 404,
    });
  });

  it("falls through to the account check when the id is not a key", async () => {
    const { policy: subject, accounts } = policy([]);
    await expect(
      subject.validateConnection({ provider: "openai" }, "5".repeat(32), { source: "Default" })
    ).rejects.toMatchObject({ status: 404 });
    expect(accounts.getById).toHaveBeenCalled();
  });

  it("rejects a malformed id before any lookup", async () => {
    const { policy: subject, apiKeys } = policy([KEY_ID]);
    await expect(
      subject.validateConnection({ provider: "openai" }, "nope", { source: "Selected" })
    ).rejects.toMatchObject({ status: 400 });
    expect(apiKeys.exists).not.toHaveBeenCalled();
  });
});

describe("ProviderAccountSelectionPolicy.validateKeylessApiKeyUse", () => {
  it("accepts a keyless API-key selection when the provider has any API key", async () => {
    const { policy: subject, apiKeys } = policy([KEY_ID]);
    await expect(
      subject.validateKeylessApiKeyUse({ provider: "anthropic" }, "Selected")
    ).resolves.toBeUndefined();
    expect(apiKeys.hasAny).toHaveBeenCalledWith("anthropic");
  });

  it("refuses it with a conflict when the provider has no API key", async () => {
    const { policy: subject } = policy([]);
    const refusal = await subject
      .validateKeylessApiKeyUse({ provider: "anthropic" }, "Selected")
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ProviderAccountSelectionPolicyError);
    expect(refusal).toMatchObject({ status: 409 });
  });
});
