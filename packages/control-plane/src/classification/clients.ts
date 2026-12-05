/**
 * Per-provider classification clients. Each makes one tool call with raw `fetch` and returns the
 * tool's input unvalidated; the service validates it against the integration's output schema.
 */

import {
  CLASSIFICATION_REQUEST_TIMEOUT_MS,
  noopClassificationOutput,
  type ClassificationIntegrationId,
  type ClassificationProviderId,
  type ClassificationTool,
} from "@open-inspect/shared/classification";
import { z } from "zod";

/** Output-token budget for an Anthropic Messages classification tool call. */
export const ANTHROPIC_CLASSIFICATION_MAX_TOKENS = 500;

/**
 * Cap on an OpenAI classification response. Every catalog OpenAI model reasons, and its reasoning
 * tokens count against `max_completion_tokens`. The request omits `reasoning_effort`, so the
 * model's default effort (medium for most) applies, and the cap must leave room for that reasoning
 * and the JSON decision after it. Usage is billed, not the cap, and the request timeout still
 * bounds the call; a cap that is reached is reported as `output_truncated`.
 */
export const OPENAI_CLASSIFICATION_MAX_COMPLETION_TOKENS = 16_000;

export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";
export const OPENAI_API_BASE_URL = "https://api.openai.com";
export const ANTHROPIC_API_VERSION = "2023-06-01";

export interface ClassifierRequest {
  integration: ClassificationIntegrationId;
  /** The model id the provider expects (catalog id without the provider prefix). */
  model: string;
  apiKey: string;
  prompt: string;
  tool: ClassificationTool;
}

export type ClassifierClient = (request: ClassifierRequest) => Promise<unknown>;

/** What went wrong with a provider call; safe to log. */
export type ClassificationUpstreamErrorKind =
  | "timeout"
  | "network"
  | "http_status"
  | "non_json"
  | "malformed_response"
  | "no_tool_call"
  | "refusal"
  | "empty_content"
  | "output_truncated";

/**
 * A provider call that failed: a non-2xx status, a timeout, a refusal, or a malformed reply. The
 * message is fixed text built from the kind and status only: provider response bodies can echo
 * key fragments (OpenAI's 401 shows the key's last characters), so they are never read into it.
 */
export class ClassificationUpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: ClassificationUpstreamErrorKind,
    /** The provider's HTTP status, when it answered. */
    readonly upstreamStatus?: number
  ) {
    super(message);
    this.name = "ClassificationUpstreamError";
  }
}

async function post(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  providerLabel: string
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CLASSIFICATION_REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    throw isTimeout(e)
      ? timeoutError(providerLabel)
      : new ClassificationUpstreamError(`Could not reach ${providerLabel}`, "network");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassificationUpstreamError(
      `${providerLabel} returned HTTP ${response.status}`,
      "http_status",
      response.status
    );
  }
  try {
    return await response.json();
  } catch (e) {
    // The timeout also covers reading the body: a provider that stalls mid-body timed out.
    if (isTimeout(e)) throw timeoutError(providerLabel);
    throw new ClassificationUpstreamError(`${providerLabel} returned a non-JSON body`, "non_json");
  }
}

function isTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

function timeoutError(providerLabel: string): ClassificationUpstreamError {
  return new ClassificationUpstreamError(
    `${providerLabel} did not answer within ${CLASSIFICATION_REQUEST_TIMEOUT_MS} ms`,
    "timeout"
  );
}

const messagesEnvelopeSchema = z.object({
  stop_reason: z.string().nullable().optional(),
  content: z.array(
    z.object({ type: z.string(), name: z.string().optional(), input: z.unknown().optional() })
  ),
});

/**
 * Anthropic Messages API. Auto tool choice and no temperature keep newer Claude models working;
 * the system prompt asks for exactly one tool call, and a text-only reply is a failure.
 */
function anthropicClient(fetchImpl: typeof fetch, baseUrl: string): ClassifierClient {
  return async ({ model, apiKey, prompt, tool }) => {
    const body = await post(
      fetchImpl,
      `${baseUrl}/v1/messages`,
      { "x-api-key": apiKey, "anthropic-version": ANTHROPIC_API_VERSION },
      {
        model,
        max_tokens: ANTHROPIC_CLASSIFICATION_MAX_TOKENS,
        system: `Answer by calling the ${tool.name} tool exactly once. Do not reply in plain text.`,
        tools: [{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }],
        tool_choice: { type: "auto", disable_parallel_tool_use: true },
        messages: [{ role: "user", content: prompt }],
      },
      "Anthropic"
    );
    const envelope = messagesEnvelopeSchema.safeParse(body);
    if (!envelope.success)
      throw new ClassificationUpstreamError("Malformed Anthropic response", "malformed_response");
    const call = envelope.data.content.find(
      (block) => block.type === "tool_use" && block.name === tool.name
    );
    if (!call) {
      if (envelope.data.stop_reason === "max_tokens") {
        throw new ClassificationUpstreamError(
          "Anthropic reached the output cap before calling the tool",
          "output_truncated"
        );
      }
      throw new ClassificationUpstreamError(
        "Anthropic replied without calling the tool",
        "no_tool_call"
      );
    }
    return call.input;
  };
}

const chatCompletionEnvelopeSchema = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.string().nullable().optional(),
      message: z.object({
        content: z.string().nullable(),
        refusal: z.string().nullable().optional(),
      }),
    })
  ),
});

/**
 * OpenAI Chat Completions in strict structured-output mode. No `temperature` (gpt-5-family models
 * reject an explicit value) and no `reasoning_effort`, so the model's default effort applies.
 */
function openAiClient(fetchImpl: typeof fetch, baseUrl: string): ClassifierClient {
  return async ({ model, apiKey, prompt, tool }) => {
    const body = await post(
      fetchImpl,
      `${baseUrl}/v1/chat/completions`,
      { Authorization: `Bearer ${apiKey}` },
      {
        model,
        max_completion_tokens: OPENAI_CLASSIFICATION_MAX_COMPLETION_TOKENS,
        messages: [{ role: "user", content: prompt }],
        response_format: {
          type: "json_schema",
          json_schema: { name: tool.name, strict: true, schema: tool.inputSchema },
        },
      },
      "OpenAI"
    );
    const envelope = chatCompletionEnvelopeSchema.safeParse(body);
    if (!envelope.success)
      throw new ClassificationUpstreamError("Malformed OpenAI response", "malformed_response");
    const choice = envelope.data.choices[0];
    if (!choice)
      throw new ClassificationUpstreamError("No choices in OpenAI response", "malformed_response");
    const { message } = choice;
    if (message.refusal) {
      throw new ClassificationUpstreamError("OpenAI refused to classify", "refusal");
    }
    if (choice.finish_reason === "length") {
      // Reasoning and output shared the cap; whatever content came back is incomplete JSON.
      throw new ClassificationUpstreamError(
        "OpenAI reached the output cap before finishing the decision",
        "output_truncated"
      );
    }
    if (!message.content)
      throw new ClassificationUpstreamError("Empty OpenAI response content", "empty_content");
    try {
      return JSON.parse(message.content);
    } catch {
      throw new ClassificationUpstreamError("OpenAI response content is not JSON", "non_json");
    }
  };
}

/** The noop test provider: no network; see `noopClassificationOutput`. */
const noopClient: ClassifierClient = async ({ integration, prompt }) =>
  noopClassificationOutput(integration, prompt);

export function createClassificationClients(
  options: { fetchImpl?: typeof fetch; anthropicBaseUrl?: string; openAiBaseUrl?: string } = {}
): Record<ClassificationProviderId, ClassifierClient> {
  // Bound so a Worker's global fetch is not called with a foreign `this`.
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  return {
    anthropic: anthropicClient(fetchImpl, options.anthropicBaseUrl ?? ANTHROPIC_API_BASE_URL),
    openai: openAiClient(fetchImpl, options.openAiBaseUrl ?? OPENAI_API_BASE_URL),
    noop: noopClient,
  };
}
