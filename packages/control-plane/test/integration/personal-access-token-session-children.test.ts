/**
 * Reading a session's child sessions with a personal access token, through the deployed Worker
 * against real D1 and the session Durable Object. These routes also admit the parent's sandbox, so
 * they must authenticate a token as a token, never as that sandbox.
 */

import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PersonalAccessTokenStore } from "../../src/db/personal-access-tokens";
import { cleanD1Tables } from "./cleanup";
import { initSession, seedEvents, seedSandboxAuth, serviceFetch } from "./helpers";
import {
  BASE,
  expectRefusal,
  issueToken,
  OTHER,
  OWNER,
  seedTokenOwners,
  withToken,
} from "./personal-access-token-helpers";

beforeEach(seedTokenOwners);
afterEach(cleanD1Tables);

/** Make `childId` a child of `parentId`, as spawning one records it. */
async function adoptChild(parentId: string, childId: string) {
  await env.DB.prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
    .bind(parentId, childId)
    .run();
}

describe("reading child sessions with a token", () => {
  it("lists and reads its owner's children with sessions.read, and is refused without it", async () => {
    const parent = await initSession({ userId: OWNER });
    const child = await initSession({ userId: OWNER, title: "Child task" });
    const hidden = await initSession({ userId: OTHER, title: "Someone else's" });
    await env.DB.prepare("UPDATE sessions SET visibility = 'private' WHERE id = ?")
      .bind(hidden.sessionName)
      .run();
    await adoptChild(parent.sessionName, child.sessionName);
    await adoptChild(parent.sessionName, hidden.sessionName);
    await seedEvents(child.stub, [
      {
        id: "child-event",
        type: "tool_call",
        data: JSON.stringify({ type: "tool_call", tool: "read_file", status: "completed" }),
        createdAt: Date.now(),
      },
    ]);
    const reader = await issueToken(OWNER, ["sessions.read"]);

    const list = await withToken(reader, `/sessions/${parent.sessionName}/children`);
    expect(list.status).toBe(200);
    const { children } = await list.json<{ children: { id: string }[] }>();
    // A private child its owner cannot see is left out, as it is for a browser session.
    expect(children.map((entry) => entry.id)).toEqual([child.sessionName]);

    const read = await withToken(
      reader,
      `/sessions/${parent.sessionName}/children/${child.sessionName}?include=trajectory`
    );
    expect(read.status).toBe(200);
    const detail = await read.json<{
      session: { id: string; title: string };
      trajectory: { events: unknown[] };
    }>();
    expect(detail.session).toMatchObject({ id: child.sessionName, title: "Child task" });
    expect(detail.trajectory.events).toHaveLength(1);
    expect(
      (await withToken(reader, `/sessions/${parent.sessionName}/children/${hidden.sessionName}`))
        .status
    ).toBe(404);

    const unrelated = await issueToken(OWNER, ["automations.read"]);
    await expectRefusal(
      await withToken(unrelated, `/sessions/${parent.sessionName}/children`),
      403,
      "permission_required"
    );
    await expectRefusal(
      await withToken(unrelated, `/sessions/${parent.sessionName}/children/${child.sessionName}`),
      403,
      "permission_required"
    );
  });

  it("is authenticated as the token, never as the parent's sandbox, on these sandbox routes", async () => {
    // The child routes also admit the parent session's sandbox, whose bearer credential skips
    // every permission check. A token must never be mistaken for one, even when the sandbox's
    // credential is byte for byte the token itself.
    const parent = await initSession({ userId: OWNER });
    const child = await initSession({ userId: OWNER });
    await adoptChild(parent.sessionName, child.sessionName);
    const token = await issueToken(OWNER, ["automations.read"]);
    await seedSandboxAuth(parent.stub, { authToken: token, sandboxId: "sb-token-shaped" });

    for (const path of [
      `/sessions/${parent.sessionName}/children`,
      `/sessions/${parent.sessionName}/children/${child.sessionName}`,
    ]) {
      // Admitted as the parent's sandbox this would answer 200; as the token it lacks sessions.read.
      await expectRefusal(await withToken(token, path), 403, "permission_required");
    }

    // Once its owner revokes the token, the same credential is refused outright rather than
    // retried as the sandbox credential it also is.
    const [issued] = await new PersonalAccessTokenStore(env.DB).list(OWNER);
    const revoked = await serviceFetch(`${BASE}/personal-access-tokens/${issued!.id}`, {
      method: "DELETE",
      as: { userId: OWNER, role: "member" },
    });
    expect(revoked.status).toBe(200);
    expect((await withToken(token, `/sessions/${parent.sessionName}/children`)).status).toBe(401);
  });
});
