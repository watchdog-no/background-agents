import { describe, expect, it, vi } from "vitest";
import {
  CLASSIFICATION_REQUEST_TIMEOUT_MS,
  SLACK_CLASSIFICATION_TOOL,
} from "@open-inspect/shared/classification";
import {
  ANTHROPIC_CLASSIFICATION_MAX_TOKENS,
  ClassificationUpstreamError,
  OPENAI_CLASSIFICATION_MAX_COMPLETION_TOKENS,
  createClassificationClients,
  type ClassifierRequest,
} from "./clients";

const OUTPUT = { targetId: "acme/api", confidence: "high", reasoning: "r", alternatives: [] };

function request(overrides: Partial<ClassifierRequest> = {}): ClassifierRequest {
  return {
    integration: "slack",
    model: "model-x",
    credential: { fields: { ANTHROPIC_API_KEY: "sk-test", OPENAI_API_KEY: "sk-test" } },
    prompt: "which repo?",
    tool: SLACK_CLASSIFICATION_TOOL,
    ...overrides,
  };
}

function fetchReturning(body: unknown, status = 200) {
  return vi.fn(
    async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
  );
}

function sentBody(fetchImpl: ReturnType<typeof fetchReturning>) {
  return JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
}

describe("anthropic classification client", () => {
  it("sends one tool call request and returns the tool input", async () => {
    const fetchImpl = fetchReturning({
      content: [
        { type: "text", text: "thinking" },
        { type: "tool_use", name: "classify_target", input: OUTPUT },
      ],
    });
    const { anthropic } = createClassificationClients({ fetchImpl });
    await expect(anthropic(request())).resolves.toEqual(OUTPUT);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.headers).toMatchObject({
      "x-api-key": "sk-test",
      "anthropic-version": "2023-06-01",
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(sentBody(fetchImpl)).toEqual({
      model: "model-x",
      max_tokens: ANTHROPIC_CLASSIFICATION_MAX_TOKENS,
      system: expect.stringContaining("classify_target"),
      tools: [
        {
          name: "classify_target",
          description: SLACK_CLASSIFICATION_TOOL.description,
          input_schema: SLACK_CLASSIFICATION_TOOL.inputSchema,
        },
      ],
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      messages: [{ role: "user", content: "which repo?" }],
    });
  });

  it("fails when the reply has no tool call", async () => {
    const { anthropic } = createClassificationClients({
      fetchImpl: fetchReturning({ content: [{ type: "text", text: "acme/api" }] }),
    });
    await expect(anthropic(request())).rejects.toThrow("without calling the tool");
  });

  it("reports the upstream status of an error reply, never its body", async () => {
    const { anthropic } = createClassificationClients({
      fetchImpl: fetchReturning("invalid x-api-key sk-ant-****abcd", 401),
    });
    const failure = await anthropic(request()).catch((e: unknown) => e);
    expect(failure).toMatchObject({
      name: "ClassificationUpstreamError",
      kind: "http_status",
      upstreamStatus: 401,
      message: "Anthropic returned HTTP 401",
    });
  });

  it("uses a base URL override", async () => {
    const fetchImpl = fetchReturning({
      content: [{ type: "tool_use", name: "classify_target", input: OUTPUT }],
    });
    const { anthropic } = createClassificationClients({
      fetchImpl,
      anthropicBaseUrl: "https://proxy.test",
    });
    await anthropic(request());
    expect(fetchImpl.mock.calls[0][0]).toBe("https://proxy.test/v1/messages");
  });
});

describe("openai classification client", () => {
  it("sends a strict structured-output request without reasoning effort", async () => {
    const fetchImpl = fetchReturning({
      choices: [{ message: { content: JSON.stringify(OUTPUT), refusal: null } }],
    });
    const { openai } = createClassificationClients({ fetchImpl });
    await expect(openai(request())).resolves.toEqual(OUTPUT);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init?.headers).toMatchObject({ Authorization: "Bearer sk-test" });
    expect(sentBody(fetchImpl)).toEqual({
      model: "model-x",
      max_completion_tokens: OPENAI_CLASSIFICATION_MAX_COMPLETION_TOKENS,
      messages: [{ role: "user", content: "which repo?" }],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "classify_target",
          strict: true,
          schema: SLACK_CLASSIFICATION_TOOL.inputSchema,
        },
      },
    });
  });

  it.each([
    [{ choices: [{ message: { content: null, refusal: "secret reason" } }] }, "refused"],
    [{ choices: [{ message: { content: null } }] }, "Empty"],
    [{ choices: [] }, "No choices"],
    [{ choices: [{ message: { content: "not json" } }] }, "not JSON"],
    [{ unexpected: true }, "Malformed"],
    [{ choices: [{ finish_reason: "length", message: { content: '{"targetId":' } }] }, "cap"],
  ])("fails on %j", async (body, message) => {
    const { openai } = createClassificationClients({ fetchImpl: fetchReturning(body) });
    await expect(openai(request())).rejects.toThrow(message);
  });
});

describe("output cap", () => {
  it("leaves OpenAI room for default reasoning and the decision", () => {
    expect(OPENAI_CLASSIFICATION_MAX_COMPLETION_TOKENS).toBeGreaterThanOrEqual(16_000);
  });

  it("reports a reached cap as output_truncated, not as malformed JSON", async () => {
    const openAiFailure = await createClassificationClients({
      fetchImpl: fetchReturning({
        choices: [{ finish_reason: "length", message: { content: "" } }],
      }),
    })
      .openai(request())
      .catch((e: ClassificationUpstreamError) => e);
    expect(openAiFailure).toMatchObject({ kind: "output_truncated" });

    const anthropicFailure = await createClassificationClients({
      fetchImpl: fetchReturning({
        stop_reason: "max_tokens",
        content: [{ type: "text", text: "thinking" }],
      }),
    })
      .anthropic(request())
      .catch((e: ClassificationUpstreamError) => e);
    expect(anthropicFailure).toMatchObject({ kind: "output_truncated" });
  });
});

describe("upstream error text", () => {
  it("omits provider-supplied text", async () => {
    const { openai } = createClassificationClients({
      fetchImpl: fetchReturning(
        { error: { message: "Incorrect API key provided: sk-proj-****wxyz" } },
        401
      ),
    });
    const failure = await openai(request()).catch((e: Error) => e);
    expect(failure).toMatchObject({ message: "OpenAI returned HTTP 401" });
    const refusal = await createClassificationClients({
      fetchImpl: fetchReturning({ choices: [{ message: { content: null, refusal: "sk-x" } }] }),
    })
      .openai(request())
      .catch((e: ClassificationUpstreamError) => e);
    expect(refusal).toMatchObject({ kind: "refusal", message: "OpenAI refused to classify" });
  });
});

describe("transport failures", () => {
  it("maps a timeout to an upstream error that names the budget", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const { openai } = createClassificationClients({
      fetchImpl: vi.fn(async () => {
        throw timeout;
      }),
    });
    const failure = openai(request());
    await expect(failure).rejects.toBeInstanceOf(ClassificationUpstreamError);
    await expect(failure).rejects.toThrow(`${CLASSIFICATION_REQUEST_TIMEOUT_MS} ms`);
  });

  it("maps a timeout while reading the body to timeout, not non_json", async () => {
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const stalled = new Response("{}", { status: 200 });
    vi.spyOn(stalled, "json").mockRejectedValue(timeout);
    const failure = await createClassificationClients({ fetchImpl: vi.fn(async () => stalled) })
      .anthropic(request())
      .catch((e: ClassificationUpstreamError) => e);
    expect(failure).toMatchObject({ kind: "timeout" });
    expect((failure as Error).message).toContain(`${CLASSIFICATION_REQUEST_TIMEOUT_MS} ms`);

    const garbage = await createClassificationClients({ fetchImpl: fetchReturning("not json") })
      .anthropic(request())
      .catch((e: ClassificationUpstreamError) => e);
    expect(garbage).toMatchObject({ kind: "non_json" });
  });

  it("maps a network error to an upstream error", async () => {
    const { anthropic } = createClassificationClients({
      fetchImpl: vi.fn(async () => {
        throw new TypeError("network down");
      }),
    });
    await expect(anthropic(request())).rejects.toThrow("Could not reach Anthropic");
  });
});

describe("noop classification client", () => {
  it("makes no request and answers the marker", async () => {
    const fetchImpl = vi.fn();
    const { noop } = createClassificationClients({ fetchImpl });
    await expect(
      noop(request({ integration: "linear", prompt: "noop-classify:acme/web" }))
    ).resolves.toMatchObject({ repoId: "acme/web", confidence: "high" });
    await expect(noop(request())).resolves.toMatchObject({ targetId: null, confidence: "low" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
