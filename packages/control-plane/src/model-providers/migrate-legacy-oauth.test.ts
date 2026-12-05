import { describe, expect, it } from "vitest";
import { planLegacyOAuthMigration } from "./migrate-legacy-oauth";

/** An unsigned JWT whose payload carries a ChatGPT account id, as OpenAI access tokens do. */
function accessTokenFor(accountId: string): string {
  const encode = (value: object) =>
    btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode({ chatgpt_account_id: accountId })}.sig`;
}

const none = new Set<string>();

describe("planLegacyOAuthMigration", () => {
  it("plans a subscription account per provider with a global refresh token", () => {
    const plan = planLegacyOAuthMigration(
      new Map([
        ["OPENAI_OAUTH_REFRESH_TOKEN", "rt-openai"],
        ["OPENAI_OAUTH_ACCOUNT_ID", "acct-1"],
        ["OPENAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT", "1"],
        ["XAI_OAUTH_REFRESH_TOKEN", "rt-xai"],
      ]),
      none,
      none
    );
    expect(plan).toEqual([
      {
        provider: "openai",
        outcome: "migrated",
        keys: [
          "OPENAI_OAUTH_REFRESH_TOKEN",
          "OPENAI_OAUTH_ACCESS_TOKEN_EXPIRES_AT",
          "OPENAI_OAUTH_ACCOUNT_ID",
        ],
        request: {
          provider: "openai",
          displayName: "ChatGPT (migrated)",
          refreshToken: "rt-openai",
          accountId: "acct-1",
        },
      },
      {
        provider: "xai",
        outcome: "migrated",
        keys: ["XAI_OAUTH_REFRESH_TOKEN"],
        request: { provider: "xai", displayName: "SuperGrok (migrated)", refreshToken: "rt-xai" },
      },
    ]);
  });

  it("takes the OpenAI account id from the cached access token when it is not stored", () => {
    const [entry] = planLegacyOAuthMigration(
      new Map([
        ["OPENAI_OAUTH_REFRESH_TOKEN", "rt"],
        ["OPENAI_OAUTH_ACCESS_TOKEN", accessTokenFor("acct-from-token")],
      ]),
      none,
      none
    );
    expect(entry.request).toMatchObject({ accountId: "acct-from-token" });
  });

  it("reports OpenAI without an account identity as incomplete", () => {
    expect(
      planLegacyOAuthMigration(new Map([["OPENAI_OAUTH_REFRESH_TOKEN", "rt"]]), none, none)
    ).toEqual([
      { provider: "openai", outcome: "incomplete", keys: ["OPENAI_OAUTH_REFRESH_TOKEN"] },
    ]);
  });

  it("leaves a provider that already has a subscription account alone", () => {
    expect(
      planLegacyOAuthMigration(new Map([["XAI_OAUTH_REFRESH_TOKEN", "rt"]]), none, new Set(["xai"]))
    ).toEqual([
      { provider: "xai", outcome: "already_connected", keys: ["XAI_OAUTH_REFRESH_TOKEN"] },
    ]);
  });

  it("reports an unreadable refresh token and ignores providers without one", () => {
    expect(
      planLegacyOAuthMigration(
        new Map([["OPENAI_OAUTH_ACCOUNT_ID", "acct"]]),
        new Set(["XAI_OAUTH_REFRESH_TOKEN"]),
        none
      )
    ).toEqual([{ provider: "xai", outcome: "decrypt_failed", keys: ["XAI_OAUTH_REFRESH_TOKEN"] }]);
  });
});
