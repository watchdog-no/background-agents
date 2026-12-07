import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { createCloudflareEnv } from "../../src/cloudflare/platform";
import { ModelProviderAccountStore } from "../../src/db/model-provider-accounts";
import { ProviderDefaultStore } from "../../src/db/provider-account-defaults";
import { SessionIndexStore } from "../../src/db/session-index";
import { initializeSession } from "../../src/session/initialize";
import { resolvedPin } from "../../src/session/pinned";
import { emptySelection } from "../../src/memory/selection";
import { resolveSessionProviderAuth } from "../../src/session/provider-account-resolution";
import { cleanD1Tables } from "./cleanup";
import { waitForSandboxStatus } from "./helpers";

const FIRST_ACCOUNT_ID = "1".repeat(32);
const SECOND_ACCOUNT_ID = "2".repeat(32);

describe("session provider auth persistence", () => {
  beforeEach(async () => {
    await cleanD1Tables();
    await env.DB.exec(
      "DELETE FROM model_provider_account_defaults; DELETE FROM model_provider_account_credentials; DELETE FROM model_provider_accounts;"
    );
  });

  it("keeps the authoritative D1 snapshot when the installation default changes", async () => {
    const accounts = new ModelProviderAccountStore(env.DB);
    const defaults = new ProviderDefaultStore(env.DB);
    await accounts.create({
      id: FIRST_ACCOUNT_ID,
      provider: "openai",
      displayName: "First",
      now: 10,
    });
    await accounts.create({
      id: SECOND_ACCOUNT_ID,
      provider: "openai",
      displayName: "Second",
      now: 20,
    });
    await defaults.set("openai", FIRST_ACCOUNT_ID, null, 30);

    const providerAuth = await resolveSessionProviderAuth(env.DB, {
      unattended: false,
      harness: "opencode",
    });
    const sessionId = `provider-auth-${Date.now()}`;
    await initializeSession(
      createCloudflareEnv(env),
      {
        sessionId,
        ownerTeamId: null,
        visibility: "workspace",
        repoOwner: null,
        repoName: null,
        repoId: null,
        harness: "opencode",
        model: "anthropic/claude-haiku-4-5",
        reasoningEffort: null,
        participantUserId: "user-1",
        platformUserId: null,
        participantCanonicalUserId: null,
        memory: resolvedPin(await emptySelection(1)),
        managedSkills: resolvedPin({
          selection: { mode: "all" },
          resolverVersion: 1,
          manifestSha256: "0".repeat(64),
          resolvedAt: 1,
          skills: [],
        }),
        providerAuth,
      },
      {
        db: env.DB,
        trace_id: "provider-auth-trace",
        request_id: "provider-auth-request",
        metrics: { queries: [], totalQueryDurationMs: 0 },
      } as never
    );

    // Init starts warming in waitUntil. Let the stubbed spawn settle before
    // changing D1 state or letting Vitest tear down its module-resolution RPC.
    await waitForSandboxStatus(env.SESSION.get(env.SESSION.idFromName(sessionId)), "failed");

    await defaults.set("openai", SECOND_ACCOUNT_ID, null, 60);

    await expect(new SessionIndexStore(env.DB).getProviderAuth(sessionId)).resolves.toEqual([
      {
        provider: "openai",
        authMode: "provider_account",
        providerAccountId: FIRST_ACCOUNT_ID,
        selectionSource: "installation_default",
      },
    ]);
  });

  it("reads a legacy scoped OAuth row written by an old worker as missing", async () => {
    const sessionId = `legacy-row-${Date.now()}`;
    await env.DB.prepare(
      `INSERT INTO sessions
         (id, title, repo_owner, repo_name, model, status, spawn_source, spawn_depth,
          created_at, updated_at)
       VALUES (?, 'Legacy', NULL, NULL, 'openai/gpt-5', 'created', 'user', 0, 1, 1)`
    )
      .bind(sessionId)
      .run();
    await env.DB.prepare(
      `INSERT INTO session_model_provider_auth
         (session_id, provider, auth_mode, selection_source, created_at)
       VALUES (?, 'openai', 'legacy_scoped_oauth', 'legacy_migration', 1)`
    )
      .bind(sessionId)
      .run();

    const store = new SessionIndexStore(env.DB);
    await expect(store.getProviderAuth(sessionId)).resolves.toEqual([]);
    await expect(store.getProviderAuthForProvider(sessionId, "openai")).resolves.toBeNull();
  });
});
