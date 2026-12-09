/**
 * Largest hosted MCP request body accepted. A tool's arguments are a prompt (capped well below this)
 * or a handful of identifiers, so anything larger is refused before it is parsed or forwarded.
 */
export const HOSTED_MCP_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/** Maximum time allowed to finish reading a hosted MCP request body before timing out with 408. */
export const HOSTED_MCP_REQUEST_BODY_TIMEOUT_MS = 15_000;

export class BodyReadTimeoutError extends Error {
  constructor() {
    super("Request body deadline exceeded");
    this.name = "BodyReadTimeoutError";
  }
}

export interface ReadBodyCappedOptions {
  readonly timeoutMs?: number;
}

/**
 * Buffer a request/response body stream under a hard byte cap (and optional read deadline):
 * returns the concatenated bytes, an empty array for a missing body, or null once the cap is
 * exceeded (the stream is cancelled at that point). Throws `BodyReadTimeoutError` when `timeoutMs`
 * elapses before the body finishes. Callers turn null / timeout into their own error response.
 */
export async function readBodyCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  options?: ReadBodyCappedOptions
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (body === null) return new Uint8Array();

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  // The cancelled read resolves as done, so only this flag tells a cut-off body from a complete one.
  let timedOut = false;
  const timeout =
    options?.timeoutMs === undefined
      ? null
      : setTimeout(() => {
          timedOut = true;
          void reader.cancel(new Error("Request body deadline exceeded")).catch(() => {});
        }, options.timeoutMs);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (timedOut) throw new BodyReadTimeoutError();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
