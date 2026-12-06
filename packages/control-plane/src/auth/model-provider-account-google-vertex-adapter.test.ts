import { describe, expect, it } from "vitest";
import { ProviderCredentialError, ProviderRefreshError } from "./model-provider-account-adapters";
import { modelProviderAccountAdapterRegistry } from "./model-provider-account-default-adapters";
import { GoogleVertexModelProviderAccountAdapter } from "./model-provider-account-google-vertex-adapter";
import { attachPublicConfig } from "../model-provider-accounts/public-config";
import type { ModelProviderAccount } from "../db/model-provider-accounts";

const adapter = new GoogleVertexModelProviderAccountAdapter();

describe("GoogleVertexModelProviderAccountAdapter", () => {
  it("is registered, keyless, unverifiable and delivers no runtime credential", () => {
    expect(modelProviderAccountAdapterRegistry.get("google-vertex")).toBeInstanceOf(
      GoogleVertexModelProviderAccountAdapter
    );
    expect(modelProviderAccountAdapterRegistry.runtimeCredentialKind("google-vertex")).toBe("none");
    expect(adapter.supportsVerification).toBe(false);
    expect(
      adapter.cachedAccess({ kind: "application_default_credentials", fields: { project: "p" } })
    ).toBeNull();
    expect("deviceAuthorization" in adapter).toBe(false);
    expect("authorizationCode" in adapter).toBe(false);
  });

  it("connects with the non-secret fields and drops cleared optional values", async () => {
    const input = adapter.parseConnectInput({
      provider: "google-vertex",
      displayName: "ADC",
      fields: { project: "demo-project", location: "", labels: { team: "a" } },
    });
    const connected = await adapter.connect(input);
    expect(connected).toEqual({
      credential: {
        kind: "application_default_credentials",
        fields: { project: "demo-project", labels: { team: "a" } },
      },
    });
    expect(connected.externalAccountId).toBeUndefined();
    expect(connected.accessTokenExpiresAt).toBeUndefined();
  });

  it("accepts a reconnect that replaces the configuration", async () => {
    const input = adapter.parseConnectInput({
      provider: "google-vertex",
      fields: { project: "other-project", location: "us-east5" },
    });
    await expect(adapter.connect(input)).resolves.toMatchObject({
      credential: { fields: { project: "other-project", location: "us-east5" } },
    });
  });

  it("rejects a secret field, a missing project and an unsafe location", async () => {
    expect(() =>
      adapter.parseConnectInput({
        provider: "google-vertex",
        displayName: "x",
        fields: { project: "demo-project", serviceAccountJson: "{}" },
      })
    ).toThrow();
    expect(() =>
      adapter.parseConnectInput({ provider: "google-vertex", displayName: "x", fields: {} })
    ).toThrow();
    const unsafe = adapter.parseConnectInput({
      provider: "google-vertex",
      displayName: "x",
      fields: { project: "demo-project", location: "evil.com/x" },
    });
    await expect(adapter.connect(unsafe)).rejects.toBeInstanceOf(ProviderCredentialError);
  });

  it("parses stored credentials strictly by schema version and shape", () => {
    const payload = { kind: "application_default_credentials", fields: { project: "p" } };
    expect(adapter.parseCredential(payload, 1)).toEqual(payload);
    expect(() => adapter.parseCredential(payload, 2)).toThrow(ProviderCredentialError);
    expect(() => adapter.parseCredential({ kind: "setup_token" }, 1)).toThrow(
      ProviderCredentialError
    );
    expect(adapter.publicConfig(adapter.parseCredential(payload, 1))).toEqual({ project: "p" });
  });

  it("has nothing to refresh", async () => {
    await expect(
      adapter.refresh({ kind: "application_default_credentials", fields: { project: "p" } })
    ).rejects.toBeInstanceOf(ProviderRefreshError);
  });
});

describe("attachPublicConfig", () => {
  const account = (provider: ModelProviderAccount["provider"], id: string, archivedAt = null) =>
    ({ id, provider, archivedAt }) as unknown as ModelProviderAccount;
  const credentials = {
    readCredentialState: async (id: string) =>
      id === "vertex"
        ? {
            payload: { kind: "application_default_credentials", fields: { project: "p" } },
            credentialSchemaVersion: 1,
          }
        : id === "broken"
          ? { payload: { nope: true }, credentialSchemaVersion: 1 }
          : null,
  } as never;

  it("adds config to keyless accounts only, never to token accounts", async () => {
    const result = await attachPublicConfig(
      [account("google-vertex", "vertex"), account("openai", "vertex")],
      credentials,
      modelProviderAccountAdapterRegistry
    );
    expect(result[0]).toMatchObject({ config: { project: "p" } });
    expect(result[1]).not.toHaveProperty("config");
  });

  it("lists an unreadable or archived keyless account without config", async () => {
    const result = await attachPublicConfig(
      [
        account("google-vertex", "broken"),
        account("google-vertex", "missing"),
        account("google-vertex", "vertex", 5 as never),
      ],
      credentials,
      modelProviderAccountAdapterRegistry
    );
    for (const entry of result) expect(entry).not.toHaveProperty("config");
  });
});
