/**
 * The compose smoke's workspace Owner: one signed-in browser login, written to
 * the running app's global store, printed as the Cookie header that carries it.
 *
 * Connecting a model provider is workspace administration. The control plane
 * accepts it only from a human browser session with `provider_accounts.manage`
 * (service actors and personal access tokens cannot hold it), and the smoke has
 * no identity provider to sign in through. So the smoke seeds the login the
 * same way the authenticated preview does (`test/support/browser-session.ts`)
 * and then connects the provider through the public API like an Owner would.
 *
 * Runs inside the app container (`scripts/compose-smoke.sh` copies the bundle
 * in), so it opens the app's own store with the app's own configuration. It
 * never creates a store: a missing file means it is pointed at the wrong place.
 *
 * Reads DATA_DIR, BROWSER_AUTH_SECRET, WEB_APP_URL. Prints one JSON line:
 * `{ "cookieHeader": "..." }`.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GLOBAL_STORE_FILE } from "../../src/node/host";
import { openNodeSqlDatabase } from "../../src/node/sqlite-database";
import { seedBrowserSession } from "../support/browser-session";

/** Long enough for the round-trip; the stack is torn down when the smoke ends. */
const OWNER_SESSION_LIFETIME_MS = 60 * 60 * 1000;

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const path = join(required("DATA_DIR"), GLOBAL_STORE_FILE);
  if (!existsSync(path)) throw new Error(`no global store at ${path}`);
  const database = openNodeSqlDatabase(path);
  try {
    const nowMs = Date.now();
    const userId = randomBytes(16).toString("hex");
    const { cookieHeader } = await seedBrowserSession(
      database,
      { publicWebOrigin: required("WEB_APP_URL"), secret: required("BROWSER_AUTH_SECRET") },
      {
        userId,
        identityId: randomUUID(),
        providerSubject: String(randomBytes(6).readUIntBE(0, 6)),
        name: "Compose Smoke Owner",
        // Emails are unique, so a rerun against the same store gets its own Owner.
        email: `compose-smoke-owner-${userId}@open-inspect.test`,
        role: "owner",
        sessionId: randomUUID(),
        token: randomBytes(32).toString("base64url"),
        nowMs,
        expiresAtMs: nowMs + OWNER_SESSION_LIFETIME_MS,
      }
    );
    process.stdout.write(`${JSON.stringify({ cookieHeader })}\n`);
  } finally {
    database.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
