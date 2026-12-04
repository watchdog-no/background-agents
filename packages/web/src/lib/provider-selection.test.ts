import { describe, expect, it } from "vitest";
import type { ModelProviderConnectionStatus } from "@open-inspect/shared/model-providers";
import { providerSelectionUsable, reconcileProviderSelections } from "./provider-selection";

const statusWithKeys = (
  keys: { id: string; unreadable?: boolean }[] | undefined
): ModelProviderConnectionStatus => ({
  id: "openai",
  subscription: null,
  apiKey: {
    configured: (keys?.length ?? 1) > 0,
    keys: keys?.map((key) => ({
      id: key.id,
      displayName: key.id,
      isDefault: false,
      fields: {},
      ...(key.unreadable ? { unreadable: true } : {}),
    })),
  },
});

describe("reconcileProviderSelections api_key pins", () => {
  it("drops a pin to a deleted key", () => {
    const selections = { openai: { mode: "api_key" as const, accountId: "gone" } };
    expect(reconcileProviderSelections(selections, [], [statusWithKeys([{ id: "k1" }])])).toEqual(
      {}
    );
  });

  it("keeps a pin to an existing key", () => {
    const selections = { openai: { mode: "api_key" as const, accountId: "k1" } };
    expect(reconcileProviderSelections(selections, [], [statusWithKeys([{ id: "k1" }])])).toBe(
      selections
    );
  });

  it("drops a pin to an unreadable key", () => {
    const selections = { openai: { mode: "api_key" as const, accountId: "k1" } };
    expect(
      reconcileProviderSelections(
        selections,
        [],
        [statusWithKeys([{ id: "k1", unreadable: true }])]
      )
    ).toEqual({});
  });

  it("keeps a default-key pin while a key exists and drops it when none do", () => {
    const selections = { openai: { mode: "api_key" as const } };
    expect(reconcileProviderSelections(selections, [], [statusWithKeys([{ id: "k1" }])])).toBe(
      selections
    );
    expect(reconcileProviderSelections(selections, [], [statusWithKeys([])])).toEqual({});
  });

  it("keeps pins when keys are not listed or statuses are unknown", () => {
    const selections = { openai: { mode: "api_key" as const, accountId: "gone" } };
    expect(reconcileProviderSelections(selections, [], [statusWithKeys(undefined)])).toBe(
      selections
    );
    expect(reconcileProviderSelections(selections, [], [])).toBe(selections);
  });

  it("reports usability of a pin", () => {
    expect(
      providerSelectionUsable(
        "openai",
        { mode: "api_key", accountId: "gone" },
        [],
        [statusWithKeys([{ id: "k1" }])]
      )
    ).toBe(false);
  });
});
