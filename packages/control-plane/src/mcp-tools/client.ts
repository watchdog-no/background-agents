/**
 * Control-plane client for the MCP tools.
 *
 * Authenticates with a personal access token the user issued to themselves in the web UI. The
 * control plane resolves it to that user and narrows the user's permissions to the token's grant,
 * so what this client can do is decided there, not here: a route refuses the token unless it
 * accepts tokens, and a permission check fails unless the token was granted the permission.
 *
 * Two servers use it. The local stdio server sends each request over the network, so the token
 * is a bearer credential on the wire: the base URL has to be `https:`, or a loopback host where
 * nothing leaves the machine, and redirects are refused rather than followed. The hosted `/mcp`
 * route instead hands each request to the control plane's own router in-process, carrying the
 * same token, so every route admits it exactly as it would a direct call.
 */

import { isPersonalAccessTokenFormat } from "@open-inspect/shared/types/personal-access-tokens";

/** Longest control-plane response this client will buffer. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const DEFAULT_TIMEOUT_MS = 30_000;

export class ControlPlaneError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** The refusal's `reason_code`, when the control plane gave one. */
    readonly reasonCode: string | null = null
  ) {
    super(message);
    this.name = "ControlPlaneError";
  }
}

/** Sends one request and resolves with its response, like `fetch` given a `Request`. */
export type ControlPlaneFetch = (request: Request) => Promise<Response>;

export interface ControlPlaneClientConfig {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  /**
   * Where requests go instead of the network. The hosted server passes the control plane's own
   * router, so no request leaves the process and the base URL is only the origin requests are
   * addressed to. Omitted, requests are sent with `fetch` and the base URL must be secure.
   */
  fetch?: ControlPlaneFetch;
  /**
   * The web app's URL, which session links are built on. Omitted or unusable, tools return no
   * link rather than a wrong one.
   */
  webAppUrl?: string;
}

type HttpMethod = "GET" | "POST" | "PATCH";

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * Hosts for which plain `http:` is accepted. The token travels in an `Authorization` header on
 * every request, so cleartext is only safe when the request cannot leave the machine. `URL`
 * reports an IPv6 host with its brackets.
 */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Resolve the configured base URL, refusing one that would transmit the token in cleartext.
 * Checked before it is stored rather than at each `fetch`, so a misconfigured server fails at
 * startup instead of leaking on its first call.
 */
function requireSecureBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ControlPlaneError(`Control plane URL is not a valid URL: ${value}`, null);
  }
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!secure) {
    throw new ControlPlaneError(
      `Control plane URL must use https (plain http only for a loopback host): ${value}`,
      null
    );
  }
  if (url.search || url.hash) {
    throw new ControlPlaneError(
      `Control plane URL must not have a query or fragment: ${value}`,
      null
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** A base URL without a trailing slash, for requests that never leave the process. */
function baseUrlOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ControlPlaneError(`Control plane URL is not a valid URL: ${value}`, null);
  }
  return url.origin;
}

/**
 * The web app's base URL without a trailing slash, or null when `value` is unset or cannot anchor
 * a link: not an http(s) URL, or one carrying credentials, a query, or a fragment.
 */
function normalizeWebAppUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * The web app page of a session, or undefined without a usable base URL. Built as the web app
 * routes it, at `/session/:id`.
 */
export function sessionWebUrl(
  webAppUrl: string | null | undefined,
  sessionId: string
): string | undefined {
  return webAppUrl ? `${webAppUrl}/session/${encodeURIComponent(sessionId)}` : undefined;
}

/**
 * What a resource route's `missing_permission` refusal is told, which does not name the
 * permission. A tool names its own grant in place of this, since it knows what it needs.
 */
export const MISSING_PERMISSION_HINT =
  "This token lacks a permission this action needs, or its owner no longer holds it. " +
  "The tool's description says which; issue a token that includes it under Settings > Access tokens.";

/** The `reason_code` of a JSON refusal body, if it has one. */
function reasonCodeOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { reason_code } = parsed as { reason_code?: unknown };
    return typeof reason_code === "string" ? reason_code : null;
  } catch {
    return null;
  }
}

/** Refusal codes the control plane answers with, and what the user can do about each. */
function refusalHint(status: number, body: string): string | null {
  if (status === 401) {
    return "The token was rejected: it is mistyped, revoked, or expired. Issue a new one under Settings > Access tokens.";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { code, permission, reason_code } = parsed as {
    code?: unknown;
    permission?: unknown;
    reason_code?: unknown;
  };
  if (code === "permission_required" && typeof permission === "string") {
    return (
      `This token was not granted ${permission}, or its owner no longer holds it. ` +
      "Issue a token that includes it under Settings > Access tokens."
    );
  }
  if (reason_code === "missing_permission") {
    // Resource routes refuse without naming the permission; the tool description names it.
    return MISSING_PERMISSION_HINT;
  }
  if (code === "personal_access_token_not_accepted") {
    return "This part of the API does not accept personal access tokens.";
  }
  return null;
}

export class ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly transport: ControlPlaneFetch | undefined;
  /** The web app's base URL for session links, or null when none is configured. */
  readonly webAppUrl: string | null;

  constructor(
    config: ControlPlaneClientConfig,
    private readonly signal?: AbortSignal
  ) {
    this.transport = config.fetch;
    // An in-process request never reaches the network, so only the network path needs https.
    this.baseUrl = config.fetch ? baseUrlOf(config.baseUrl) : requireSecureBaseUrl(config.baseUrl);
    if (!isPersonalAccessTokenFormat(config.token)) {
      // The value itself is never echoed: it may be a real credential pasted into the wrong place.
      throw new ControlPlaneError(
        "OPEN_INSPECT_TOKEN is not a personal access token (expected oi_pat_ followed by 64 hex characters)",
        null
      );
    }
    this.token = config.token;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.webAppUrl = normalizeWebAppUrl(config.webAppUrl);
  }

  /** Bind every HTTP step of one tool call without affecting concurrent calls. */
  withSignal(signal: AbortSignal): ControlPlaneClient {
    return new ControlPlaneClient(
      {
        baseUrl: this.baseUrl,
        token: this.token,
        timeoutMs: this.timeoutMs,
        fetch: this.transport,
        webAppUrl: this.webAppUrl ?? undefined,
      },
      signal
    );
  }

  /** GET a control-plane path and parse the JSON body. */
  get(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    return this.sendJson("GET", path, { query });
  }

  /** GET a control-plane path and return its text body unchanged. */
  async getText(path: string): Promise<string> {
    const { body } = await this.send("GET", path, { headers: { Accept: "text/*" } });
    return body;
  }

  /** POST a JSON body to a control-plane path and parse the JSON response. */
  post(
    path: string,
    body: unknown,
    options?: { headers?: Record<string, string> }
  ): Promise<unknown> {
    return this.sendJson("POST", path, { body, headers: options?.headers });
  }

  /** PATCH a JSON body to a control-plane path and parse the JSON response. */
  patch(path: string, body: unknown): Promise<unknown> {
    return this.sendJson("PATCH", path, { body });
  }

  private async sendJson(
    method: HttpMethod,
    path: string,
    options: RequestOptions
  ): Promise<unknown> {
    const { body, status } = await this.send(method, path, options);
    try {
      return JSON.parse(body);
    } catch {
      throw new ControlPlaneError(
        `${method} ${path} returned non-JSON: ${body.slice(0, 200)}`,
        status
      );
    }
  }

  private async send(
    method: HttpMethod,
    path: string,
    options: RequestOptions
  ): Promise<{ body: string; status: number }> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      ...options.headers,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let body: string;
    try {
      // A late response to an earlier step must not dispatch a cancelled write.
      this.signal?.throwIfAborted();
      const signal = this.signal
        ? AbortSignal.any([this.signal, controller.signal])
        : controller.signal;
      const init: RequestInit = {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
      };
      const exchange = async () => {
        const answered = this.transport
          ? // In-process: nothing is followed, and Workers refuses `redirect: "error"` on a Request.
            await this.transport(new Request(url.toString(), init))
          : await fetch(url.toString(), {
              ...init,
              // A redirect would carry the bearer token to wherever the response points. The
              // control plane never redirects an API call, so one means something in between is
              // misbehaving.
              redirect: "error",
            });
        // Inside the same timer as the fetch: `fetch` resolves on headers, so a control plane that
        // sends headers and then stalls the body would hang the tool call if the timeout ended
        // here.
        return { answered, text: await readCapped(answered, signal) };
      };
      // The network honours the signal itself. The in-process router does not, so the timeout and
      // cancellation are enforced around it instead: the caller stops waiting, though a route that
      // already started a write may still finish it.
      ({ answered: response, text: body } = this.transport
        ? await untilAborted(exchange(), signal)
        : await exchange());
    } catch (cause) {
      this.signal?.throwIfAborted();
      // A cap breach already says exactly what happened; rewrapping it would hide that.
      if (cause instanceof ControlPlaneError) throw cause;
      const reason = controller.signal.aborted
        ? `timed out after ${this.timeoutMs}ms`
        : cause instanceof Error
          ? cause.message
          : String(cause);
      throw new ControlPlaneError(`${method} ${path} failed: ${reason}`, null);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const hint = refusalHint(response.status, body);
      throw new ControlPlaneError(
        `${method} ${path} returned ${response.status}: ${body.slice(0, 500)}` +
          (hint ? `\n${hint}` : ""),
        response.status,
        reasonCodeOf(body)
      );
    }

    return { body, status: response.status };
  }
}

/** Settle with `work`, or reject with the signal's reason as soon as it aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // An abandoned exchange may still fail later; that failure has no one left to report to.
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Read a response body, refusing to buffer more than `MAX_RESPONSE_BYTES`.
 *
 * Streamed rather than `response.text()`-then-measured: the cap has to bound what is allocated,
 * and a session diff can be arbitrarily large. Counting is in bytes off the wire, not string
 * length. An oversized body is an error rather than a truncation, because truncated JSON only
 * resurfaces later as a parse failure that blames the wrong thing.
 */
async function readCapped(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";

  const decoder = new TextDecoder("utf-8");
  const reader = response.body.getReader();
  // A timeout or cancellation cancels the stream, so an abandoned read does not keep it open. The
  // cancelled read then ends as if the body were complete, so the signal is checked after the loop:
  // a partial body must never pass for a whole one.
  const cancel = () => void reader.cancel().catch(() => {});
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        throw new ControlPlaneError(
          `response exceeded ${MAX_RESPONSE_BYTES} bytes; narrow the request (a limit, or a single session)`,
          response.status
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", cancel);
    // An abort or an over-cap throw leaves the stream open; cancelling lets the socket close.
    void reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}
