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
import type { ApiKeyFieldValue } from "@open-inspect/shared/model-providers";
import { z } from "zod";
import { bedrockConverseUrl, bedrockRegion, readCappedText } from "../auth/amazon-bedrock";
import {
  GOOGLE_TOKEN_REQUEST_TIMEOUT_MS,
  GoogleTokenError,
  getServiceAccountAccessToken,
  parseServiceAccountJson,
} from "../auth/google-service-account";
import {
  VERTEX_ANTHROPIC_VERSION,
  VERTEX_LABELS_HEADER,
  encodeVertexLabelsHeader,
  isVertexClaudeModel,
  vertexLabels,
  vertexModelUrl,
  vertexTarget,
} from "../auth/google-vertex";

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

/**
 * Output-token budget for a Gemini classification call. Thinking tokens count against it, so it
 * leaves room for the model's reasoning and the function call after it.
 */
export const GEMINI_CLASSIFICATION_MAX_OUTPUT_TOKENS = 8_000;

/**
 * Output-token budget for a Bedrock Converse classification call. Amazon Ergo rejects a limit
 * under this and always reasons, so reasoning tokens count against it; one budget serves every
 * Bedrock model.
 */
export const BEDROCK_CLASSIFICATION_MAX_TOKENS = 8_192;

export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";
export const OPENAI_API_BASE_URL = "https://api.openai.com";
export const ANTHROPIC_API_VERSION = "2023-06-01";

export interface ClassifierRequest {
  integration: ClassificationIntegrationId;
  /** The model id the provider expects (catalog id without the provider prefix). */
  model: string;
  /**
   * The stored credential's fields as saved, keyed by field name: one secret for most providers,
   * several for Google Vertex AI (service account JSON, project, location, labels). Each client
   * reads the fields it needs.
   */
  credential: { fields: Readonly<Record<string, ApiKeyFieldValue>> };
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
  | "output_truncated"
  | "model_unavailable";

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
  providerLabel: string,
  timeoutMs: number = CLASSIFICATION_REQUEST_TIMEOUT_MS,
  /** Lets a provider refine a failed response (it may read the body; it must not echo it). */
  refineHttpError?: (response: Response) => Promise<ClassificationUpstreamError | undefined>
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw isTimeout(e)
      ? timeoutError(providerLabel)
      : new ClassificationUpstreamError(`Could not reach ${providerLabel}`, "network");
  }
  if (!response.ok) {
    const refined = await refineHttpError?.(response);
    await response.body?.cancel().catch(() => undefined);
    if (refined) throw refined;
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
  return async ({ model, credential, prompt, tool }) => {
    const body = await post(
      fetchImpl,
      `${baseUrl}/v1/messages`,
      {
        "x-api-key": requiredSecret(credential.fields, "ANTHROPIC_API_KEY", "Anthropic"),
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
      { model, ...anthropicToolRequest(prompt, tool) },
      "Anthropic"
    );
    return parseAnthropicToolCall(body, tool, "Anthropic");
  };
}

/** The Messages request body shared by Anthropic's API and Claude on Vertex AI (minus the model). */
function anthropicToolRequest(prompt: string, tool: ClassificationTool) {
  return {
    max_tokens: ANTHROPIC_CLASSIFICATION_MAX_TOKENS,
    system: `Answer by calling the ${tool.name} tool exactly once. Do not reply in plain text.`,
    tools: [{ name: tool.name, description: tool.description, input_schema: tool.inputSchema }],
    tool_choice: { type: "auto", disable_parallel_tool_use: true },
    messages: [{ role: "user", content: prompt }],
  };
}

function parseAnthropicToolCall(
  body: unknown,
  tool: ClassificationTool,
  providerLabel: string
): unknown {
  const envelope = messagesEnvelopeSchema.safeParse(body);
  if (!envelope.success)
    throw new ClassificationUpstreamError(
      `Malformed ${providerLabel} response`,
      "malformed_response"
    );
  const call = envelope.data.content.find(
    (block) => block.type === "tool_use" && block.name === tool.name
  );
  if (!call) {
    if (envelope.data.stop_reason === "max_tokens") {
      throw new ClassificationUpstreamError(
        `${providerLabel} reached the output cap before calling the tool`,
        "output_truncated"
      );
    }
    throw new ClassificationUpstreamError(
      `${providerLabel} replied without calling the tool`,
      "no_tool_call"
    );
  }
  return call.input;
}

/** A required non-empty string field of the stored credential. */
function requiredSecret(
  fields: Readonly<Record<string, ApiKeyFieldValue>>,
  name: string,
  providerLabel: string
): string {
  const value = fields[name];
  if (typeof value !== "string" || !value) {
    throw new ClassificationUpstreamError(
      `The stored ${providerLabel} credential is incomplete`,
      "malformed_response"
    );
  }
  return value;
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
  return async ({ model, credential, prompt, tool }) => {
    const body = await post(
      fetchImpl,
      `${baseUrl}/v1/chat/completions`,
      { Authorization: `Bearer ${requiredSecret(credential.fields, "OPENAI_API_KEY", "OpenAI")}` },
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

/**
 * Vertex AI's function-declaration schema is an OpenAPI subset: upper-case type names, `nullable`
 * instead of a `["string", "null"]` type union, and no `additionalProperties`. The tool schemas
 * are JSON Schema (they also serve Anthropic and OpenAI strict mode), so convert them here.
 */
export function toVertexSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toVertexSchema);
  if (typeof schema !== "object" || schema === null) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties") continue;
    if (key === "type") {
      const types = (Array.isArray(value) ? value : [value]).filter(
        (type): type is string => typeof type === "string"
      );
      const concrete = types.filter((type) => type !== "null");
      if (concrete.length > 0) out.type = concrete[0].toUpperCase();
      if (types.includes("null")) out.nullable = true;
    } else if (key === "properties" && typeof value === "object" && value !== null) {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, toVertexSchema(property)])
      );
    } else if (key === "items") {
      out.items = toVertexSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const geminiEnvelopeSchema = z.object({
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  candidates: z
    .array(
      z.object({
        finishReason: z.string().nullable().optional(),
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  functionCall: z
                    .object({ name: z.string().optional(), args: z.unknown().optional() })
                    .optional(),
                })
              )
              .optional(),
          })
          .optional(),
      })
    )
    .optional(),
});

/** Finish reasons that mean the model declined or was blocked rather than answered. */
const GEMINI_REFUSAL_FINISH_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
]);

const VERTEX_LABEL = "Google Vertex AI";

/** Map a failed service-account token exchange onto the classification error kinds. */
function mapTokenError(e: unknown): never {
  if (e instanceof GoogleTokenError) {
    if (e.kind === "rejected") {
      // As an upstream 401: the stored service account is revoked or wrong, an admin fixes it.
      throw new ClassificationUpstreamError(
        `${VERTEX_LABEL} rejected the service account`,
        "http_status",
        401
      );
    }
    if (e.kind === "timeout") throw timeoutError(VERTEX_LABEL);
    if (e.kind === "http_status") {
      throw new ClassificationUpstreamError(e.message, "http_status", e.upstreamStatus);
    }
    if (e.kind === "key_unusable") {
      throw new ClassificationUpstreamError(
        `${VERTEX_LABEL} service account key could not be used`,
        "http_status",
        401
      );
    }
    if (e.kind === "malformed_response") {
      throw new ClassificationUpstreamError(
        `${VERTEX_LABEL} returned an unusable token response`,
        "malformed_response"
      );
    }
    throw new ClassificationUpstreamError(`Could not reach ${VERTEX_LABEL}`, "network");
  }
  throw e;
}

/**
 * Google Vertex AI. Claude models use `rawPredict` (the Messages shape, no `model` in the body,
 * labels in a header); Gemini models use `generateContent` with one forced function call and
 * labels in the body. The access token comes from the stored service account.
 */
function vertexClient(fetchImpl: typeof fetch): ClassifierClient {
  return async ({ model, credential, prompt, tool }) => {
    const { fields } = credential;
    const parsed = parseServiceAccountJson(
      requiredSecret(fields, "serviceAccountJson", VERTEX_LABEL)
    );
    const target = vertexTarget(fields);
    if (!parsed.ok || !target) {
      throw new ClassificationUpstreamError(
        `The stored ${VERTEX_LABEL} credential is incomplete`,
        "malformed_response"
      );
    }
    const claude = isVertexClaudeModel(model);
    const url = vertexModelUrl(
      target,
      claude ? "anthropic" : "google",
      model,
      claude ? "rawPredict" : "generateContent"
    );
    if (!url) {
      throw new ClassificationUpstreamError(
        `${VERTEX_LABEL} model id is not valid`,
        "malformed_response"
      );
    }
    // One budget covers the token exchange and the model call.
    const deadlineMs = Date.now() + CLASSIFICATION_REQUEST_TIMEOUT_MS;
    const remainingMs = () => deadlineMs - Date.now();
    let accessToken: string;
    try {
      accessToken = await getServiceAccountAccessToken(parsed.key, {
        fetchImpl,
        timeoutMs: Math.max(1, Math.min(GOOGLE_TOKEN_REQUEST_TIMEOUT_MS, remainingMs())),
      });
    } catch (e) {
      mapTokenError(e);
    }
    const labels = vertexLabels(fields);
    const headers: Record<string, string> = { Authorization: `Bearer ${accessToken}` };

    if (claude) {
      if (labels) headers[VERTEX_LABELS_HEADER] = encodeVertexLabelsHeader(labels);
      const body = await post(
        fetchImpl,
        url,
        headers,
        { anthropic_version: VERTEX_ANTHROPIC_VERSION, ...anthropicToolRequest(prompt, tool) },
        VERTEX_LABEL,
        Math.max(1, remainingMs())
      );
      return parseAnthropicToolCall(body, tool, VERTEX_LABEL);
    }

    const body = await post(
      fetchImpl,
      url,
      headers,
      {
        systemInstruction: {
          parts: [
            {
              text: `Answer by calling the ${tool.name} function exactly once. Do not reply in plain text.`,
            },
          ],
        },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: tool.name,
                description: tool.description,
                parameters: toVertexSchema(tool.inputSchema),
              },
            ],
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tool.name] } },
        generationConfig: { maxOutputTokens: GEMINI_CLASSIFICATION_MAX_OUTPUT_TOKENS },
        ...(labels ? { labels } : {}),
      },
      VERTEX_LABEL,
      Math.max(1, remainingMs())
    );
    const envelope = geminiEnvelopeSchema.safeParse(body);
    if (!envelope.success) {
      throw new ClassificationUpstreamError(
        `Malformed ${VERTEX_LABEL} response`,
        "malformed_response"
      );
    }
    if (envelope.data.promptFeedback?.blockReason) {
      throw new ClassificationUpstreamError(`${VERTEX_LABEL} blocked the prompt`, "refusal");
    }
    const candidate = envelope.data.candidates?.[0];
    if (!candidate) {
      throw new ClassificationUpstreamError(
        `No candidates in ${VERTEX_LABEL} response`,
        "malformed_response"
      );
    }
    const call = candidate.content?.parts?.find(
      (part) => part.functionCall?.name === tool.name
    )?.functionCall;
    if (!call) {
      if (candidate.finishReason === "MAX_TOKENS") {
        throw new ClassificationUpstreamError(
          `${VERTEX_LABEL} reached the output cap before calling the function`,
          "output_truncated"
        );
      }
      if (candidate.finishReason && GEMINI_REFUSAL_FINISH_REASONS.has(candidate.finishReason)) {
        throw new ClassificationUpstreamError(`${VERTEX_LABEL} declined to classify`, "refusal");
      }
      throw new ClassificationUpstreamError(
        `${VERTEX_LABEL} replied without calling the function`,
        "no_tool_call"
      );
    }
    return call.args;
  };
}

const BEDROCK_LABEL = "Amazon Bedrock";

const bedrockEnvelopeSchema = z.object({
  stopReason: z.string().nullable().optional(),
  output: z
    .object({
      message: z
        .object({
          content: z
            .array(
              z.object({
                toolUse: z
                  .object({ name: z.string().optional(), input: z.unknown().optional() })
                  .optional(),
              })
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
});

/** Stop reasons that mean the model or a guardrail declined rather than answered. */
const BEDROCK_REFUSAL_STOP_REASONS = new Set(["content_filtered", "guardrail_intervened"]);

/**
 * Narrow phrases of a 400 `ValidationException` that are about the model itself (an unknown id,
 * or one that needs an inference profile). Any other 400, such as a toolConfig problem, stays an
 * ordinary failure so a request-shape bug is not blamed on the model. Matched, never copied.
 */
const BEDROCK_MODEL_VALIDATION =
  /provided model identifier is invalid|invalid model identifier|inference profile|on-demand throughput isn.t supported/i;
/** A 403 `AccessDeniedException` about the model rather than the key. */
const BEDROCK_MODEL_ACCESS = /access to the model|model access/i;
const BEDROCK_ERROR_BODY_MAX_BYTES = 2_048;

async function refineBedrockError(
  response: Response
): Promise<ClassificationUpstreamError | undefined> {
  if (response.status !== 400 && response.status !== 403) return undefined;
  const text = await readCappedText(response, BEDROCK_ERROR_BODY_MAX_BYTES);
  const pattern = response.status === 400 ? BEDROCK_MODEL_VALIDATION : BEDROCK_MODEL_ACCESS;
  if (!pattern.test(text)) return undefined;
  return new ClassificationUpstreamError(
    `${BEDROCK_LABEL} rejected the model id`,
    "model_unavailable",
    response.status
  );
}

/**
 * Amazon Bedrock Converse with a Bedrock API key as the bearer token. One tool, forced by
 * `toolChoice`, and the answer is the tool call's input. No effort is sent: Ergo rejects effort
 * `none` and the models' own default applies. A single deadline covers the call.
 */
function bedrockClient(fetchImpl: typeof fetch): ClassifierClient {
  return async ({ model, credential, prompt, tool }) => {
    const { fields } = credential;
    const apiKey = requiredSecret(fields, "apiKey", BEDROCK_LABEL);
    const region = bedrockRegion(fields);
    const url = region && bedrockConverseUrl(region, model);
    if (!url) {
      throw new ClassificationUpstreamError(
        `The stored ${BEDROCK_LABEL} credential is incomplete`,
        "malformed_response"
      );
    }
    const body = await post(
      fetchImpl,
      url,
      { Authorization: `Bearer ${apiKey}` },
      {
        system: [
          {
            text: `Answer by calling the ${tool.name} tool exactly once. Do not reply in plain text.`,
          },
        ],
        messages: [{ role: "user", content: [{ text: prompt }] }],
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: tool.name,
                description: tool.description,
                inputSchema: { json: tool.inputSchema },
              },
            },
          ],
          toolChoice: { tool: { name: tool.name } },
        },
        inferenceConfig: { maxTokens: BEDROCK_CLASSIFICATION_MAX_TOKENS },
      },
      BEDROCK_LABEL,
      CLASSIFICATION_REQUEST_TIMEOUT_MS,
      refineBedrockError
    );
    const envelope = bedrockEnvelopeSchema.safeParse(body);
    if (!envelope.success) {
      throw new ClassificationUpstreamError(
        `Malformed ${BEDROCK_LABEL} response`,
        "malformed_response"
      );
    }
    const call = envelope.data.output?.message?.content?.find(
      (block) => block.toolUse?.name === tool.name
    )?.toolUse;
    if (!call) {
      const stop = envelope.data.stopReason;
      if (stop === "max_tokens") {
        throw new ClassificationUpstreamError(
          `${BEDROCK_LABEL} reached the output cap before calling the tool`,
          "output_truncated"
        );
      }
      if (stop && BEDROCK_REFUSAL_STOP_REASONS.has(stop)) {
        throw new ClassificationUpstreamError(`${BEDROCK_LABEL} declined to classify`, "refusal");
      }
      throw new ClassificationUpstreamError(
        `${BEDROCK_LABEL} replied without calling the tool`,
        "no_tool_call"
      );
    }
    return call.input;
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
    "google-vertex": vertexClient(fetchImpl),
    "amazon-bedrock": bedrockClient(fetchImpl),
    noop: noopClient,
  };
}
