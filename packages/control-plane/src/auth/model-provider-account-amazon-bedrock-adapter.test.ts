import { describe, expect, it } from "vitest";
import { ProviderCredentialError, ProviderRefreshError } from "./model-provider-account-adapters";
import { modelProviderAccountAdapterRegistry } from "./model-provider-account-default-adapters";
import { AmazonBedrockModelProviderAccountAdapter } from "./model-provider-account-amazon-bedrock-adapter";
import { attachPublicConfig } from "../model-provider-accounts/public-config";
import type { ModelProviderAccount } from "../db/model-provider-accounts";

const adapter = new AmazonBedrockModelProviderAccountAdapter();

describe("AmazonBedrockModelProviderAccountAdapter", () => {
  it("is registered, keyless, unverifiable and delivers no runtime credential", () => {
    expect(modelProviderAccountAdapterRegistry.get("amazon-bedrock")).toBeInstanceOf(
      AmazonBedrockModelProviderAccountAdapter
    );
    expect(modelProviderAccountAdapterRegistry.runtimeCredentialKind("amazon-bedrock")).toBe(
      "none"
    );
    expect(adapter.supportsVerification).toBe(false);
    expect(
      adapter.cachedAccess({ kind: "aws_default_credentials", fields: { region: "us-east-1" } })
    ).toBeNull();
    expect("deviceAuthorization" in adapter).toBe(false);
    expect("authorizationCode" in adapter).toBe(false);
  });

  it("connects with the region and requires one from the list", async () => {
    const withRegion = await adapter.connect(
      adapter.parseConnectInput({
        provider: "amazon-bedrock",
        displayName: "AWS",
        fields: { region: "eu-west-1" },
      })
    );
    expect(withRegion).toEqual({
      credential: { kind: "aws_default_credentials", fields: { region: "eu-west-1" } },
    });
    expect(withRegion.externalAccountId).toBeUndefined();
    for (const fields of [{ region: "" }, {}]) {
      expect(() =>
        adapter.parseConnectInput({ provider: "amazon-bedrock", displayName: "AWS", fields })
      ).toThrow();
    }
  });

  it("accepts a reconnect and rejects a secret field or a region outside the list", async () => {
    await expect(
      adapter.connect(
        adapter.parseConnectInput({ provider: "amazon-bedrock", fields: { region: "us-west-2" } })
      )
    ).resolves.toMatchObject({ credential: { fields: { region: "us-west-2" } } });
    expect(() =>
      adapter.parseConnectInput({
        provider: "amazon-bedrock",
        displayName: "x",
        fields: { apiKey: "ABSKx" },
      })
    ).toThrow();
    for (const region of ["evil.com/x", "mars-north-1"]) {
      expect(() =>
        adapter.parseConnectInput({
          provider: "amazon-bedrock",
          displayName: "x",
          fields: { region },
        })
      ).toThrow();
    }
  });

  it("parses stored credentials strictly by schema version and shape", () => {
    const payload = { kind: "aws_default_credentials", fields: { region: "us-east-1" } };
    expect(adapter.parseCredential(payload, 1)).toEqual(payload);
    expect(() => adapter.parseCredential(payload, 2)).toThrow(ProviderCredentialError);
    expect(() =>
      adapter.parseCredential({ kind: "application_default_credentials", fields: {} }, 1)
    ).toThrow(ProviderCredentialError);
    expect(adapter.publicConfig(adapter.parseCredential(payload, 1))).toEqual({
      region: "us-east-1",
    });
  });

  it("has nothing to refresh", async () => {
    await expect(
      adapter.refresh({ kind: "aws_default_credentials", fields: {} })
    ).rejects.toBeInstanceOf(ProviderRefreshError);
  });

  it("adds its region to the account response", async () => {
    const result = await attachPublicConfig(
      [
        {
          id: "a",
          provider: "amazon-bedrock",
          archivedAt: null,
        } as unknown as ModelProviderAccount,
      ],
      {
        readCredentialState: async () => ({
          payload: { kind: "aws_default_credentials", fields: { region: "us-west-2" } },
          credentialSchemaVersion: 1,
        }),
      } as never,
      modelProviderAccountAdapterRegistry
    );
    expect(result[0]).toMatchObject({ config: { region: "us-west-2" } });
  });
});
