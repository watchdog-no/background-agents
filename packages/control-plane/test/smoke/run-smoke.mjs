/**
 * The compose smoke's session round-trip.
 *
 * Runs against a booted stack (see `scripts/compose-smoke.sh`) and drives one
 * session the way a caller does: create it, store and read back an attachment,
 * mint a WebSocket token, subscribe a client socket, send a prompt, and wait
 * for the stand-in sandbox's reply to arrive back on that socket. Every call is
 * a signed HTTP request against the published API, so this exercises the
 * container's real routing, admission, persistence, and both WebSocket roles
 * without reaching into its database.
 *
 * Before the session, an Owner connects the noop provider through the same
 * route the web app's Model Providers settings use: sessions refuse a model
 * whose provider is not connected.
 *
 * The Owner also stores a generated Google Vertex service account (a locally
 * generated RSA key, never a real credential; the save-time check is offline, so
 * no Google call is made) and configures then removes a keyless Vertex account.
 * It does the same for Amazon Bedrock with a fake API key (no AWS call is made).
 *
 * Reads CONTROL_PLANE_URL, FAKE_MODAL_URL, SERVICE_AUTH_SECRET_SLACK_BOT,
 * SERVICE_AUTH_SECRET_WEB, and SMOKE_OWNER_COOKIE (the Owner's login, from
 * `seed-owner-session.ts`).
 */

import { generateKeyPairSync } from "node:crypto";
import { buildServiceAuthHeaders } from "@open-inspect/shared/service-auth";
import { WebSocket } from "ws";

const CONTROL_PLANE_URL = process.env.CONTROL_PLANE_URL ?? "http://localhost:8787";
const FAKE_MODAL_URL = process.env.FAKE_MODAL_URL ?? "http://localhost:9900";
const SERVICE = "slack-bot";
const SERVICE_SECRET = process.env.SERVICE_AUTH_SECRET_SLACK_BOT ?? "";
const WEB_SERVICE_SECRET = process.env.SERVICE_AUTH_SECRET_WEB ?? "";
const OWNER_COOKIE = process.env.SMOKE_OWNER_COOKIE ?? "";
/** The bridge's canned answer; the stand-in host sends exactly this. */
const BRIDGE_REPLY = process.env.BRIDGE_REPLY ?? "Acknowledged by the smoke bridge.";

/**
 * The smoke's caller: a verified Slack service asserting one actor. Admission
 * enrolls the actor as a canonical user on first sight, so the run needs no
 * seeded rows and touches no private schema.
 */
const ACTOR = "slack:U-COMPOSE-SMOKE";
const ACTOR_EMAIL = "compose-smoke@open-inspect.test";
const CHANNEL_SCOPE = "slack:CCOMPOSESMOKE";

/** Budgets for the two waits that depend on the container doing real work. */
const PROMPT_ROUND_TRIP_TIMEOUT_MS = 60_000;
const SUBSCRIBE_TIMEOUT_MS = 15_000;

function fail(message, detail) {
  console.error(`\nFAIL: ${message}`);
  if (detail !== undefined) console.error(detail);
  process.exit(1);
}

function pass(message) {
  console.log(`  ok  ${message}`);
}

/**
 * A signed request with exactly the body bytes that were signed. `headers` are
 * sent as given; the signature covers method, path, query, body and actor.
 */
async function signedRequest(path, { method = "GET", body, headers = {} } = {}) {
  const url = `${CONTROL_PLANE_URL}${path}`;
  const authHeaders = await buildServiceAuthHeaders({
    service: SERVICE,
    secret: SERVICE_SECRET,
    method,
    url,
    body,
    actor: ACTOR,
  });
  return fetch(url, { method, headers: { ...authHeaders, ...headers }, body });
}

async function signedFetch(path, { method = "GET", body } = {}) {
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  const response = await signedRequest(path, {
    method,
    body: serialized,
    headers: serialized === undefined ? {} : { "Content-Type": "application/json" },
  });
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function health() {
  const response = await fetch(`${CONTROL_PLANE_URL}/healthz`);
  if (!response.ok) fail(`/healthz returned ${response.status}`);
  const body = await response.json();
  if (body.status !== "ok") fail("/healthz did not report ok", body);
  if (!(body.migrations_applied > 0)) fail("no migrations applied", body);
  if (body.cron !== "running") fail("cron loop is not running", body);
  if (body.alarm_clock !== "running") fail("alarm clock is not running", body);
  pass(`healthz: ${body.migrations_applied} migrations, cron and alarm clock running`);
}

/**
 * Connect the noop provider as the Owner: a browser login forwarded by the web
 * service, which is the only caller provider administration accepts. The key
 * is arbitrary; noop's validator accepts any non-empty value and the stand-in
 * sandbox calls no provider.
 */
async function connectNoopProvider() {
  const path = "/model-providers/noop/api-keys";
  const url = `${CONTROL_PLANE_URL}${path}`;
  const body = JSON.stringify({ fields: { NOOP_API_KEY: "compose-smoke-noop-key" } });
  const authHeaders = await buildServiceAuthHeaders({
    service: "web",
    secret: WEB_SERVICE_SECRET,
    method: "POST",
    url,
    body,
  });
  const response = await fetch(url, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json", Cookie: OWNER_COOKIE },
    body,
  });
  const result = await response.json().catch(() => null);
  if (response.status !== 201) fail(`connecting noop returned ${response.status}`, result);
  if (!result?.keyId) fail("connecting noop returned no keyId", result);
  pass(`noop provider connected by the Owner: key ${result.keyId}`);
}

/** An Owner request: a browser login forwarded by the web service. */
async function ownerFetch(path, { method = "GET", body } = {}) {
  const url = `${CONTROL_PLANE_URL}${path}`;
  const serialized = body === undefined ? undefined : JSON.stringify(body);
  const authHeaders = await buildServiceAuthHeaders({
    service: "web",
    secret: WEB_SERVICE_SECRET,
    method,
    url,
    body: serialized,
  });
  const response = await fetch(url, {
    method,
    headers: {
      ...authHeaders,
      Cookie: OWNER_COOKIE,
      ...(serialized === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: serialized,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function vertexStatus() {
  const { status, body } = await ownerFetch("/model-providers");
  if (status !== 200) fail(`GET /model-providers returned ${status}`, body);
  const vertex = body?.providers?.find((provider) => provider.id === "google-vertex");
  if (!vertex) fail("google-vertex is missing from the provider status", body);
  return vertex;
}

/** A service account key file with a throwaway RSA key: well-formed, authorizes nothing. */
function fakeServiceAccountJson() {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return JSON.stringify({
    type: "service_account",
    project_id: "compose-smoke-project",
    private_key_id: "0123456789abcdef0123456789abcdef01234567",
    private_key: privateKey,
    client_email: "compose-smoke@compose-smoke-project.iam.gserviceaccount.com",
  });
}

/**
 * Store a Vertex service account and read the status back. Only the offline
 * structural check runs on save; the provider check is a separate verify route
 * the smoke never calls, so nothing here reaches Google.
 */
async function connectVertexServiceAccount() {
  const { status, body } = await ownerFetch("/model-providers/google-vertex/api-keys", {
    method: "POST",
    body: {
      fields: {
        serviceAccountJson: fakeServiceAccountJson(),
        project: "compose-smoke-project",
        location: "global",
        labels: { team: "compose-smoke" },
      },
    },
  });
  if (status !== 201) fail(`storing the Vertex service account returned ${status}`, body);
  if (!body?.keyId) fail("storing the Vertex service account returned no keyId", body);
  const vertex = await vertexStatus();
  if (!vertex.apiKey?.configured) fail("Vertex does not show a configured service account", vertex);
  if (JSON.stringify(vertex).includes("PRIVATE KEY")) fail("the status leaks the private key");
  const storedKey = vertex.apiKey.keys?.find((key) => key.id === body.keyId);
  if (storedKey?.displayName !== "compose-smoke@compose-smoke-project") {
    fail("the Vertex service account is not named from its email", storedKey);
  }
  const keyStatus = storedKey.fields?.serviceAccountJson;
  if (keyStatus?.keyId !== "0123456789abcdef0123456789abcdef01234567" || "last4" in keyStatus) {
    fail("the Vertex service account is not identified by its private_key_id", keyStatus);
  }
  pass(`Vertex service account stored and configured: key ${body.keyId}`);

  // A key that is not a service account is refused at save time, offline.
  const refused = await ownerFetch("/model-providers/google-vertex/api-keys", {
    method: "POST",
    body: {
      fields: {
        serviceAccountJson: JSON.stringify({ type: "external_account" }),
        project: "compose-smoke-project",
      },
    },
  });
  if (refused.status !== 400) fail(`an external account returned ${refused.status}`, refused.body);
  pass("a non-service-account key is refused at save time");
}

/** Configure the keyless Vertex account, see it in the status, then remove it. */
async function exerciseKeylessVertex() {
  const created = await ownerFetch("/model-provider-accounts", {
    method: "POST",
    body: {
      provider: "google-vertex",
      displayName: "Compose smoke keyless",
      fields: { project: "compose-smoke-project", location: "global" },
    },
  });
  if (created.status !== 201)
    fail(`configuring keyless Vertex returned ${created.status}`, created.body);
  const accountId = created.body?.account?.id;
  if (!accountId) fail("configuring keyless Vertex returned no account id", created.body);
  if (created.body.account.config?.project !== "compose-smoke-project") {
    fail("the keyless account does not echo its project", created.body);
  }
  const connected = await vertexStatus();
  if (!connected.subscription?.connected)
    fail("keyless Vertex is not shown as connected", connected);
  pass(`keyless Vertex configured: account ${accountId}`);

  const removed = await ownerFetch(`/model-provider-accounts/${accountId}`, { method: "DELETE" });
  if (removed.status !== 204)
    fail(`removing keyless Vertex returned ${removed.status}`, removed.body);
  const after = await vertexStatus();
  if (after.subscription?.connected) fail("keyless Vertex is still connected after removal", after);
  if (!after.apiKey?.configured) fail("removing keyless Vertex dropped the service account", after);
  pass("keyless Vertex removed; the service account is untouched");
}

async function bedrockStatus() {
  const { status, body } = await ownerFetch("/model-providers");
  if (status !== 200) fail(`GET /model-providers returned ${status}`, body);
  const bedrock = body?.providers?.find((provider) => provider.id === "amazon-bedrock");
  if (!bedrock) fail("amazon-bedrock is missing from the provider status", body);
  return bedrock;
}

/**
 * Store a fake Bedrock API key and read the status back. Only the offline
 * structural check runs on save; verify is a separate route the smoke never
 * calls, so nothing here reaches AWS.
 */
async function connectBedrockApiKey() {
  const fakeKey = "ABSKcomposesmokenotarealkey";
  const { status, body } = await ownerFetch("/model-providers/amazon-bedrock/api-keys", {
    method: "POST",
    body: { fields: { apiKey: fakeKey, region: "us-east-1" } },
  });
  if (status !== 201) fail(`storing the Bedrock API key returned ${status}`, body);
  if (!body?.keyId) fail("storing the Bedrock API key returned no keyId", body);
  const bedrock = await bedrockStatus();
  if (!bedrock.apiKey?.configured) fail("Bedrock does not show a configured API key", bedrock);
  if (JSON.stringify(bedrock).includes(fakeKey)) fail("the status leaks the Bedrock API key");
  pass(`Bedrock API key stored and configured: key ${body.keyId}`);
}

/** Configure the keyless Bedrock account, see it in the status, then remove it. */
async function exerciseKeylessBedrock() {
  const created = await ownerFetch("/model-provider-accounts", {
    method: "POST",
    body: {
      provider: "amazon-bedrock",
      displayName: "Compose smoke keyless",
      fields: { region: "us-east-1" },
    },
  });
  if (created.status !== 201)
    fail(`configuring keyless Bedrock returned ${created.status}`, created.body);
  const accountId = created.body?.account?.id;
  if (!accountId) fail("configuring keyless Bedrock returned no account id", created.body);
  if (created.body.account.config?.region !== "us-east-1") {
    fail("the keyless account does not echo its region", created.body);
  }
  const connected = await bedrockStatus();
  if (!connected.subscription?.connected)
    fail("keyless Bedrock is not shown as connected", connected);
  pass(`keyless Bedrock configured: account ${accountId}`);

  const removed = await ownerFetch(`/model-provider-accounts/${accountId}`, { method: "DELETE" });
  if (removed.status !== 204)
    fail(`removing keyless Bedrock returned ${removed.status}`, removed.body);
  const after = await bedrockStatus();
  if (after.subscription?.connected)
    fail("keyless Bedrock is still connected after removal", after);
  if (!after.apiKey?.configured) fail("removing keyless Bedrock dropped the API key", after);
  pass("keyless Bedrock removed; the API key is untouched");
}

async function createSession() {
  // No repository target: the session needs no SCM call, which keeps the smoke
  // off the network. Repository resolution has its own coverage.
  const { status, body } = await signedFetch("/sessions", {
    method: "POST",
    body: {
      name: "compose smoke",
      // Connected above; the stand-in sandbox calls no provider.
      model: "noop/default",
      actorEmail: ACTOR_EMAIL,
      actorDisplayName: "Compose Smoke",
    },
  });
  if (status !== 201) fail(`session create returned ${status}`, body);
  if (!body?.sessionId) fail("session create returned no sessionId", body);
  pass(`session created: ${body.sessionId}`);
  return body.sessionId;
}

async function mintWsToken(sessionId) {
  const { status, body } = await signedFetch(`/sessions/${sessionId}/ws-token`, {
    method: "POST",
    body: {},
  });
  if (status !== 200) fail(`ws-token returned ${status}`, body);
  if (!body?.token) fail("ws-token returned no token", body);
  pass("websocket token minted");
  return body.token;
}

/**
 * Subscribe a client socket and resolve once the server acknowledges it, so the
 * prompt is only sent when the socket is guaranteed to receive the replay.
 */
function subscribeClient(sessionId, token) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(
      `${CONTROL_PLANE_URL.replace(/^http/, "ws")}/sessions/${sessionId}/ws`
    );
    const received = [];
    const timer = setTimeout(
      () => reject(new Error("client socket was never acknowledged")),
      SUBSCRIBE_TIMEOUT_MS
    );

    socket.on("open", () => {
      socket.send(JSON.stringify({ type: "subscribe", token, clientId: "compose-smoke" }));
    });
    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      received.push(message);
      if (message.type === "subscribed") {
        clearTimeout(timer);
        resolve({ socket, received });
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on("close", (code) => {
      clearTimeout(timer);
      reject(new Error(`client socket closed with ${code}`));
    });
  });
}

/** Resolve when a message satisfying `predicate` arrives on the client socket. */
function waitForMessage(socket, received, predicate, description) {
  const existing = received.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${description}`)),
      PROMPT_ROUND_TRIP_TIMEOUT_MS
    );
    socket.on("message", (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      received.push(message);
      if (predicate(message)) {
        clearTimeout(timer);
        resolve(message);
      }
    });
  });
}

/** A 1x1 PNG: the smallest file the attachment route accepts as an image. */
const ATTACHMENT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64"
);

/**
 * Store an attachment and read it back, whole and by range, through the public
 * API. This is the application's own S3 client against the stack's object
 * store: the put with its content type, the head a ranged read starts from,
 * and both kinds of get.
 */
async function attachmentRoundTrip(sessionId) {
  const form = new FormData();
  form.append("file", new Blob([ATTACHMENT_PNG], { type: "image/png" }), "smoke.png");
  // Serialized once so the signature covers the exact multipart bytes sent.
  const encoded = new Request("http://smoke.invalid/", { method: "POST", body: form });
  const body = new Uint8Array(await encoded.arrayBuffer());
  const upload = await signedRequest(
    `/sessions/${sessionId}/attachments?channel=${encodeURIComponent(CHANNEL_SCOPE)}`,
    {
      method: "POST",
      body,
      headers: { "Content-Type": encoded.headers.get("Content-Type") },
    }
  );
  const uploaded = await upload.json().catch(() => null);
  if (upload.status !== 201) fail(`attachment upload returned ${upload.status}`, uploaded);
  if (!uploaded?.attachmentId) fail("attachment upload returned no attachmentId", uploaded);
  const path = `/sessions/${sessionId}/attachments/${uploaded.attachmentId}`;

  const whole = await signedRequest(path);
  const wholeBytes = Buffer.from(await whole.arrayBuffer());
  if (whole.status !== 200) fail(`attachment read returned ${whole.status}`);
  if (whole.headers.get("Content-Type") !== "image/png") {
    fail(`attachment read returned Content-Type ${whole.headers.get("Content-Type")}`);
  }
  if (!wholeBytes.equals(ATTACHMENT_PNG)) fail("attachment read returned different bytes");

  const start = 8;
  const end = 15;
  const ranged = await signedRequest(path, { headers: { Range: `bytes=${start}-${end}` } });
  const rangedBytes = Buffer.from(await ranged.arrayBuffer());
  if (ranged.status !== 206) fail(`ranged attachment read returned ${ranged.status}`);
  const expectedRange = `bytes ${start}-${end}/${ATTACHMENT_PNG.length}`;
  if (ranged.headers.get("Content-Range") !== expectedRange) {
    fail(`ranged read returned Content-Range ${ranged.headers.get("Content-Range")}`);
  }
  if (!rangedBytes.equals(ATTACHMENT_PNG.subarray(start, end + 1))) {
    fail("ranged attachment read returned different bytes");
  }
  pass(`attachment ${uploaded.attachmentId} stored, read whole, and read by range`);
}

async function fakeModalState() {
  const response = await fetch(`${FAKE_MODAL_URL}/__smoke/state`);
  if (!response.ok) fail(`stand-in Modal host returned ${response.status}`);
  return response.json();
}

async function main() {
  if (!SERVICE_SECRET) fail("SERVICE_AUTH_SECRET_SLACK_BOT is not set");
  if (!WEB_SERVICE_SECRET) fail("SERVICE_AUTH_SECRET_WEB is not set");
  if (!OWNER_COOKIE) fail("SMOKE_OWNER_COOKIE is not set");

  console.log("compose smoke: session round-trip");
  await health();

  await connectNoopProvider();
  await connectVertexServiceAccount();
  await exerciseKeylessVertex();
  await connectBedrockApiKey();
  await exerciseKeylessBedrock();
  const sessionId = await createSession();
  await attachmentRoundTrip(sessionId);
  const token = await mintWsToken(sessionId);
  const { socket, received } = await subscribeClient(sessionId, token);
  pass("client socket subscribed");

  const promptContent = "Say hello from the compose smoke.";
  const prompt = await signedFetch(
    `/sessions/${sessionId}/prompt?channel=${encodeURIComponent(CHANNEL_SCOPE)}`,
    {
      method: "POST",
      body: { content: promptContent },
    }
  );
  if (prompt.status !== 200 && prompt.status !== 202) {
    fail(`prompt returned ${prompt.status}`, prompt.body);
  }
  // Everything below is matched against this id. Without it the smoke would
  // accept any canned reply and could not tell a lost or altered prompt from a
  // delivered one.
  const messageId = prompt.body?.messageId;
  if (!messageId) fail("prompt returned no messageId", prompt.body);
  pass(`prompt accepted: message ${messageId}`);

  // The reply travels sandbox -> control plane -> client socket, so seeing it
  // here proves the spawn, the sandbox socket, dispatch, and the client fan-out.
  await waitForMessage(
    socket,
    received,
    (message) =>
      message.type === "sandbox_event" &&
      message.event?.type === "token" &&
      message.event.messageId === messageId &&
      message.event.content === BRIDGE_REPLY,
    `the sandbox's token event for message ${messageId}`
  );
  pass("sandbox reply reached the client socket as a token event");

  await waitForMessage(
    socket,
    received,
    (message) =>
      message.type === "sandbox_event" &&
      message.event?.type === "execution_complete" &&
      message.event.messageId === messageId &&
      message.event.success === true,
    `the turn for message ${messageId} to complete`
  );
  pass("turn completed");
  socket.close();

  const state = await fakeModalState();
  if (state.createRequests.length < 1) fail("no sandbox was requested", state);
  if (state.bridgeConnections < 1) fail("the bridge never connected", state);
  if (state.generationHandshakes < 1) fail("the bridge never acknowledged its generation", state);
  if (state.rejectedTokens > 0) fail("the stand-in rejected a control-plane token", state);
  // The sandbox has to have been handed this exact prompt, not merely some
  // prompt: dispatch that dropped or rewrote the content would otherwise pass.
  const delivered = state.promptsReceived.find((entry) => entry.messageId === messageId);
  if (!delivered) fail(`the bridge never received message ${messageId}`, state);
  if (delivered.content !== promptContent) {
    fail(`the bridge received altered content: ${delivered.content}`, state);
  }
  pass(
    `stand-in Modal host: ${state.createRequests.length} create, ` +
      `${state.bridgeConnections} bridge connect, message ${messageId} delivered verbatim, ` +
      `${state.generationHandshakes} generation handshake, 0 rejected tokens`
  );

  console.log("\ncompose smoke: session round-trip passed");
  process.exit(0);
}

main().catch((error) => fail(error.message, error.stack));
