/**
 * Shared setup for the integration tests that call token-accepting routes through the deployed
 * Worker: the users who own tokens, issuing a token straight into storage, and calling a route as it.
 */

import { createExecutionContext, env, SELF } from "cloudflare:test";
import { expect } from "vitest";
import type { PermissionId } from "@open-inspect/shared/rbac";
import { PersonalAccessTokenStore } from "../../src/db/personal-access-tokens";
import { cleanD1Tables } from "./cleanup";
import { routeRequest, seedActiveUser } from "./helpers";

export const BASE = "https://cp.test";
export const OWNER = "77777777777777777777777777777777";
export const OTHER = "88888888888888888888888888888888";
export const ADMIN = "99999999999999999999999999999999";

/**
 * A clean database with OWNER and OTHER as members, by the default role assignment, and ADMIN
 * promoted to administrator. Run it in `beforeEach`.
 */
export async function seedTokenOwners(): Promise<void> {
  await cleanD1Tables();
  for (const userId of [OWNER, OTHER, ADMIN]) await seedActiveUser(userId);
  await env.DB.prepare(
    "UPDATE user_role_assignments SET role_id = 'role_builtin_administrator' WHERE user_id = ?"
  )
    .bind(ADMIN)
    .run();
}

export async function issueToken(userId: string, permissions: PermissionId[]): Promise<string> {
  return (await issueTokenWithId(userId, permissions)).token;
}

/** `issueToken`, with the id its audit rows and grant are recorded under. */
export async function issueTokenWithId(
  userId: string,
  permissions: PermissionId[]
): Promise<{ token: string; id: string }> {
  const result = await new PersonalAccessTokenStore(env.DB).issue({
    userId,
    name: "integration",
    permissions,
    expiresAt: Date.now() + 60 * 60 * 1000,
    now: Date.now(),
    requestId: "integration",
  });
  if (result.kind !== "issued") throw new Error("token was not issued");
  return { token: result.token.token, id: result.token.id };
}

export function withToken(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
) {
  return SELF.fetch(`${BASE}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
}

/** `withToken`, against a Worker running with the given teams enforcement mode. */
export async function withTokenIn(
  mode: "off" | "shadow" | "on",
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
) {
  return routeRequest(
    new Request(`${BASE}${path}`, {
      method: init.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    }),
    { ...env, TEAMS_ENFORCEMENT: mode },
    createExecutionContext()
  );
}

export async function expectRefusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toMatchObject({ code });
}
