import { describe, expect, it, vi } from "vitest";
import {
  CLASSIFICATION_REQUEST_TIMEOUT_MS,
  SLACK_CLASSIFICATION_TOOL,
} from "@open-inspect/shared/classification";
import {
  BEDROCK_CLASSIFICATION_MAX_TOKENS,
  ClassificationUpstreamError,
  createClassificationClients,
  type ClassifierRequest,
} from "./clients";

const OUTPUT = { targetId: "acme/api", confidence: "high", reasoning: "r", alternatives: [] };
const NOVA = "global.amazon.nova-2-lite-v1:0";
const ERGO = "global.amazon.ergo-1.0";
const KEY = "ABSKsecret123";

function request(overrides: Partial<ClassifierRequest> = {}, fields = {}) {
  return {
    integration: "slack",
    model: NOVA,
    credential: { fields: { apiKey: KEY, region: "eu-west-1", ...fields } },
    prompt: "which repo?",
    tool: SLACK_CLASSIFICATION_TOOL,
    ...overrides,
  } as ClassifierRequest;
}

const toolUse = (input: unknown = OUTPUT, name = SLACK_CLASSIFICATION_TOOL.name) =>
  new Response(
    JSON.stringify({
      stopReason: "tool_use",
      output: {
        message: { role: "assistant", content: [{ toolUse: { toolUseId: "t", name, input } }] },
      },
    })
  );

function client(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) =>
    handler(String(input), init)
  );
  return {
    fetchImpl,
    run: createClassificationClients({ fetchImpl: fetchImpl as unknown as typeof fetch })[
      "amazon-bedrock"
    ],
  };
}

const sentBody = (fetchImpl: ReturnType<typeof client>["fetchImpl"]) =>
  JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));

describe("amazon-bedrock classification client", () => {
  it("calls Converse on the regional host with a bearer key and one forced tool", async () => {
    const { fetchImpl, run } = client(() => toolUse());
    expect(await run(request())).toEqual(OUTPUT);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(
      "https://bedrock-runtime.eu-west-1.amazonaws.com/model/global.amazon.nova-2-lite-v1%3A0/converse"
    );
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
    const body = sentBody(fetchImpl);
    expect(body.messages).toEqual([{ role: "user", content: [{ text: "which repo?" }] }]);
    expect(body.toolConfig.toolChoice).toEqual({ tool: { name: "classify_target" } });
    expect(body.toolConfig.tools).toHaveLength(1);
    expect(body.toolConfig.tools[0].toolSpec).toMatchObject({
      name: "classify_target",
      inputSchema: { json: SLACK_CLASSIFICATION_TOOL.inputSchema },
    });
  });

  it("respects Ergo's rules: an output limit of at least 8,192 and no effort", async () => {
    expect(BEDROCK_CLASSIFICATION_MAX_TOKENS).toBeGreaterThanOrEqual(8_192);
    const { fetchImpl, run } = client(() => toolUse());
    await run(request({ model: ERGO }));
    const body = sentBody(fetchImpl);
    expect(body.inferenceConfig).toEqual({ maxTokens: BEDROCK_CLASSIFICATION_MAX_TOKENS });
    expect(Object.keys(body).sort()).toEqual([
      "inferenceConfig",
      "messages",
      "system",
      "toolConfig",
    ]);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/model/global.amazon.ergo-1.0/converse");
  });

  it.each([
    ["us-east-1", "amazon.nova-pro-v1:0", "amazon.nova-pro-v1%3A0"],
    ["eu-west-1", "amazon.nova-pro-v1:0", "eu.amazon.nova-pro-v1%3A0"],
    ["ap-northeast-1", "amazon.nova-pro-v1:0", "apac.amazon.nova-pro-v1%3A0"],
    ["eu-central-1", "amazon.nova-micro-v1:0", "eu.amazon.nova-micro-v1%3A0"],
    ["ap-southeast-2", "amazon.nova-micro-v1:0", "amazon.nova-micro-v1%3A0"],
    ["ca-central-1", "amazon.nova-pro-v1:0", "amazon.nova-pro-v1%3A0"],
  ])("sends %s %s as %s", async (region, model, wire) => {
    const { fetchImpl, run } = client(() => toolUse());
    await run(request({ model }, { region }));
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      `https://bedrock-runtime.${region}.amazonaws.com/model/${wire}/converse`
    );
  });

  it("defaults the region and encodes an id that tries to change the path", async () => {
    const { fetchImpl, run } = client(() => toolUse());
    await run(request({ model: "a/../b?x" }, { region: undefined }));
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/a%2F..%2Fb%3Fx/converse"
    );
  });

  it("fails without fetching on a missing key or a stored non-region", async () => {
    const { fetchImpl, run } = client(() => toolUse());
    await expect(run(request({}, { apiKey: "" }))).rejects.toMatchObject({
      kind: "malformed_response",
    });
    await expect(run(request({}, { region: "evil.com/x" }))).rejects.toMatchObject({
      kind: "malformed_response",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses one deadline for the call", async () => {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    const { run } = client(() => toolUse());
    await run(request());
    spy.mockRestore();
    expect(timeouts).toEqual([CLASSIFICATION_REQUEST_TIMEOUT_MS]);
  });

  it.each([401, 403, 429, 500])("surfaces HTTP %i with its status and no body", async (status) => {
    const { run } = client(() => new Response(`oops ${KEY}`, { status }));
    const error = (await run(request()).catch((e: unknown) => e)) as ClassificationUpstreamError;
    expect(error).toBeInstanceOf(ClassificationUpstreamError);
    expect(error).toMatchObject({ kind: "http_status", upstreamStatus: status });
    expect(error.message).not.toContain(KEY);
  });

  it("maps a 404 to a plain status and a model ValidationException to model_unavailable", async () => {
    const missing = await client(() => new Response("{}", { status: 404 }))
      .run(request())
      .catch((e: unknown) => e as ClassificationUpstreamError);
    expect(missing).toMatchObject({ kind: "http_status", upstreamStatus: 404 });
    const invalidModel = (await client(
      () =>
        new Response(JSON.stringify({ message: "The provided model identifier is invalid." }), {
          status: 400,
        })
    )
      .run(request())
      .catch((e: unknown) => e)) as ClassificationUpstreamError;
    expect(invalidModel).toMatchObject({ kind: "model_unavailable", upstreamStatus: 400 });
    expect(invalidModel.message).not.toContain("identifier");
    for (const message of [
      "This model doesn't support toolConfig with toolChoice",
      "Malformed input request: model returned an unexpected shape",
      "The model's maxTokens is out of range",
    ]) {
      const toolConfig = await client(
        () => new Response(JSON.stringify({ message }), { status: 400 })
      )
        .run(request())
        .catch((e: unknown) => e as ClassificationUpstreamError);
      expect(toolConfig, message).toMatchObject({ kind: "http_status", upstreamStatus: 400 });
    }
    for (const message of [
      "Invocation of model ID amazon.nova-pro-v1:0 with on-demand throughput isn't supported. Retry with an inference profile",
      "The provided model identifier is invalid.",
    ]) {
      const profile = await client(() => new Response(JSON.stringify({ message }), { status: 400 }))
        .run(request())
        .catch((e: unknown) => e as ClassificationUpstreamError);
      expect(profile, message).toMatchObject({ kind: "model_unavailable", upstreamStatus: 400 });
    }
    const otherValidation = await client(
      () => new Response(JSON.stringify({ message: "Malformed input request" }), { status: 400 })
    )
      .run(request())
      .catch((e: unknown) => e as ClassificationUpstreamError);
    expect(otherValidation).toMatchObject({ kind: "http_status", upstreamStatus: 400 });
  });

  it("maps a 403 about model access to model_unavailable and any other 403 to an auth status", async () => {
    const access = (await client(
      () =>
        new Response(
          JSON.stringify({
            message: "You don't have access to the model with the specified model ID.",
          }),
          { status: 403 }
        )
    )
      .run(request())
      .catch((e: unknown) => e)) as ClassificationUpstreamError;
    expect(access).toMatchObject({ kind: "model_unavailable", upstreamStatus: 403 });
    expect(access.message).not.toContain("specified");
    const plain = await client(
      () =>
        new Response(JSON.stringify({ message: "The security token is invalid" }), { status: 403 })
    )
      .run(request())
      .catch((e: unknown) => e as ClassificationUpstreamError);
    expect(plain).toMatchObject({ kind: "http_status", upstreamStatus: 403 });
  });

  it("reads at most about 2KB of an error body", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1_024;
        controller.enqueue(new Uint8Array(1_024).fill(97));
        if (pulled > 1_000_000) controller.close();
      },
    });
    const error = await client(() => new Response(body, { status: 400 }))
      .run(request())
      .catch((e: unknown) => e as ClassificationUpstreamError);
    expect(error).toMatchObject({ kind: "http_status" });
    expect(pulled).toBeLessThanOrEqual(8 * 1_024);
  });

  it("reports truncation, refusal, a missing tool call and malformed bodies", async () => {
    const reply = (body: unknown) =>
      client(() => new Response(JSON.stringify(body))).run(request());
    await expect(
      reply({ stopReason: "max_tokens", output: { message: { content: [{ text: "..." }] } } })
    ).rejects.toMatchObject({ kind: "output_truncated" });
    await expect(
      reply({ stopReason: "guardrail_intervened", output: { message: { content: [] } } })
    ).rejects.toMatchObject({ kind: "refusal" });
    await expect(
      reply({ stopReason: "end_turn", output: { message: { content: [{ text: "hi" }] } } })
    ).rejects.toMatchObject({ kind: "no_tool_call" });
    await expect(client(() => toolUse(OUTPUT, "other_tool")).run(request())).rejects.toMatchObject({
      kind: "no_tool_call",
    });
    await expect(reply({ output: 5 })).rejects.toMatchObject({ kind: "malformed_response" });
    await expect(client(() => new Response("not json")).run(request())).rejects.toMatchObject({
      kind: "non_json",
    });
  });

  it("maps a network failure and a timeout", async () => {
    await expect(
      client(() => {
        throw new Error("offline");
      }).run(request())
    ).rejects.toMatchObject({ kind: "network" });
    await expect(
      client(() => {
        throw Object.assign(new Error("t"), { name: "TimeoutError" });
      }).run(request())
    ).rejects.toMatchObject({ kind: "timeout" });
  });
});
