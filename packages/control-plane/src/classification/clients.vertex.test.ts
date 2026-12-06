import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLASSIFICATION_REQUEST_TIMEOUT_MS,
  LINEAR_CLASSIFICATION_TOOL,
  SLACK_CLASSIFICATION_TOOL,
} from "@open-inspect/shared/classification";
import { clearServiceAccountTokenCache } from "../auth/google-service-account";
import { fakeServiceAccountJson } from "../auth/google-service-account.test-support";
import {
  ClassificationUpstreamError,
  GEMINI_CLASSIFICATION_MAX_OUTPUT_TOKENS,
  createClassificationClients,
  toVertexSchema,
  type ClassifierRequest,
} from "./clients";

beforeEach(() => clearServiceAccountTokenCache());

const OUTPUT = { targetId: "acme/api", confidence: "high", reasoning: "r", alternatives: [] };
const CLAUDE = "claude-sonnet-5-5@default";
const GEMINI = "gemini-4-hydrogen";

async function request(overrides: Partial<ClassifierRequest> = {}, fieldOverrides = {}) {
  return {
    integration: "slack",
    model: GEMINI,
    credential: {
      fields: {
        serviceAccountJson: await fakeServiceAccountJson(),
        project: "demo-project",
        location: "global",
        ...fieldOverrides,
      },
    },
    prompt: "which repo?",
    tool: SLACK_CLASSIFICATION_TOOL,
    ...overrides,
  } as ClassifierRequest;
}

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function fetchWith(modelHandler: Handler, tokenResponse?: Response) {
  return vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === "https://oauth2.googleapis.com/token") {
      return (
        tokenResponse ??
        new Response(JSON.stringify({ access_token: "ya29.tok", expires_in: 3600 }))
      );
    }
    return modelHandler(url, init);
  });
}

const geminiCall = (args: unknown = OUTPUT, name = SLACK_CLASSIFICATION_TOOL.name) =>
  new Response(
    JSON.stringify({
      candidates: [
        { content: { parts: [{ functionCall: { name, args } }] }, finishReason: "STOP" },
      ],
    })
  );

function client(fetchImpl: ReturnType<typeof fetchWith>) {
  return createClassificationClients({ fetchImpl: fetchImpl as unknown as typeof fetch })[
    "google-vertex"
  ];
}

function sentBody(fetchImpl: ReturnType<typeof fetchWith>): Record<string, unknown> {
  const call = fetchImpl.mock.calls.find(
    ([url]) => String(url) !== "https://oauth2.googleapis.com/token"
  )!;
  return JSON.parse(String(call[1]?.body));
}

describe("google-vertex classification client: Gemini", () => {
  it("calls generateContent with a forced function call and body labels", async () => {
    const fetchImpl = fetchWith(() => geminiCall());
    const result = await client(fetchImpl)(
      await request({}, { labels: { team: "platform", env: "prod" } })
    );
    expect(result).toEqual(OUTPUT);
    const [, call] = fetchImpl.mock.calls;
    expect(call[0]).toBe(
      `https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/google/models/${GEMINI}:generateContent`
    );
    expect((call[1]?.headers as Record<string, string>).Authorization).toBe("Bearer ya29.tok");
    expect((call[1]?.headers as Record<string, string>)["X-Vertex-AI-Labels"]).toBeUndefined();
    const body = sentBody(fetchImpl);
    expect(body.labels).toEqual({ team: "platform", env: "prod" });
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "which repo?" }] }]);
    expect(body.toolConfig).toEqual({
      functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["classify_target"] },
    });
    expect(body.generationConfig).toEqual({
      maxOutputTokens: GEMINI_CLASSIFICATION_MAX_OUTPUT_TOKENS,
    });
    const declaration = (body.tools as any)[0].functionDeclarations[0];
    expect(declaration.name).toBe("classify_target");
    expect(declaration.parameters.type).toBe("OBJECT");
    expect(declaration.parameters.properties.targetId).toMatchObject({
      type: "STRING",
      nullable: true,
    });
    expect(JSON.stringify(declaration.parameters)).not.toContain("additionalProperties");
  });

  it("omits labels when none are stored and uses the regional host", async () => {
    const fetchImpl = fetchWith(() => geminiCall());
    await client(fetchImpl)(await request({}, { location: "europe-west4" }));
    expect(String(fetchImpl.mock.calls[1][0])).toContain(
      "https://europe-west4-aiplatform.googleapis.com/v1/projects/demo-project/locations/europe-west4/"
    );
    expect("labels" in sentBody(fetchImpl)).toBe(false);
  });

  it.each(["us", "eu"])("uses the multi-region rep host for %s", async (location) => {
    const fetchImpl = fetchWith(() => geminiCall());
    await client(fetchImpl)(await request({}, { location }));
    expect(String(fetchImpl.mock.calls[1][0])).toContain(
      `https://aiplatform.${location}.rep.googleapis.com/v1/projects/demo-project/locations/${location}/`
    );
  });

  it("defaults a missing location to the global host", async () => {
    const fetchImpl = fetchWith(() => geminiCall());
    await client(fetchImpl)(await request({}, { location: undefined }));
    expect(String(fetchImpl.mock.calls[1][0])).toContain("https://aiplatform.googleapis.com/");
  });

  it("shares one budget between the token exchange and the model call", async () => {
    const timeouts: number[] = [];
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      timeouts.push(ms);
      return realTimeout(ms);
    });
    let clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        clock += 9_000; // a slow token endpoint
        return new Response(JSON.stringify({ access_token: "ya29.tok", expires_in: 3600 }));
      }
      return geminiCall();
    });
    try {
      await client(fetchImpl)(await request());
    } finally {
      vi.restoreAllMocks();
    }
    const [tokenTimeoutMs, callTimeoutMs] = timeouts;
    expect(tokenTimeoutMs).toBeLessThanOrEqual(CLASSIFICATION_REQUEST_TIMEOUT_MS);
    expect(callTimeoutMs).toBe(CLASSIFICATION_REQUEST_TIMEOUT_MS - 9_000);
  });

  it("converts the Linear tool schema too", async () => {
    const fetchImpl = fetchWith(() =>
      geminiCall({ repoId: null }, LINEAR_CLASSIFICATION_TOOL.name)
    );
    await client(fetchImpl)(await request({ tool: LINEAR_CLASSIFICATION_TOOL }));
    const declaration = (sentBody(fetchImpl).tools as any)[0].functionDeclarations[0];
    expect(declaration.parameters.properties.repoId.nullable).toBe(true);
    expect(declaration.parameters.properties.alternatives).toMatchObject({
      type: "ARRAY",
      items: { type: "STRING" },
    });
  });

  it.each([
    [{ promptFeedback: { blockReason: "SAFETY" } }, "refusal"],
    [{ candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "no" }] } }] }, "refusal"],
    [{ candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [] } }] }, "output_truncated"],
    [
      { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "hi" }] } }] },
      "no_tool_call",
    ],
    [{ candidates: [] }, "malformed_response"],
    [{ candidates: "x" }, "malformed_response"],
  ])("maps the reply %j to %s", async (body, kind) => {
    const fetchImpl = fetchWith(() => new Response(JSON.stringify(body)));
    await expect(client(fetchImpl)(await request())).rejects.toMatchObject({ kind });
  });
});

describe("google-vertex classification client: Claude", () => {
  const claudeReply = (input: unknown = OUTPUT) =>
    new Response(
      JSON.stringify({
        stop_reason: "tool_use",
        content: [{ type: "tool_use", name: "classify_target", input }],
      })
    );

  it("calls rawPredict without a model in the body and labels in the header", async () => {
    const fetchImpl = fetchWith(() => claudeReply());
    const result = await client(fetchImpl)(
      await request({ model: CLAUDE }, { labels: { team: "platform" } })
    );
    expect(result).toEqual(OUTPUT);
    const call = fetchImpl.mock.calls[1];
    expect(call[0]).toBe(
      `https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global/publishers/anthropic/models/${CLAUDE}:rawPredict`
    );
    const headers = call[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer ya29.tok");
    expect(JSON.parse(atob(headers["X-Vertex-AI-Labels"]))).toEqual({ team: "platform" });
    const body = sentBody(fetchImpl);
    expect(body.anthropic_version).toBe("vertex-2023-10-16");
    expect("model" in body).toBe(false);
    expect("labels" in body).toBe(false);
    expect(body.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
    expect((body.tools as any)[0].input_schema).toEqual(SLACK_CLASSIFICATION_TOOL.inputSchema);
  });

  it("sends no label header without labels", async () => {
    const fetchImpl = fetchWith(() => claudeReply());
    await client(fetchImpl)(await request({ model: CLAUDE }));
    expect(
      (fetchImpl.mock.calls[1][1]?.headers as Record<string, string>)["X-Vertex-AI-Labels"]
    ).toBeUndefined();
  });

  it("fails like the Anthropic client when no tool is called", async () => {
    const fetchImpl = fetchWith(
      () => new Response(JSON.stringify({ stop_reason: "max_tokens", content: [] }))
    );
    await expect(client(fetchImpl)(await request({ model: CLAUDE }))).rejects.toMatchObject({
      kind: "output_truncated",
      message: expect.stringContaining("Google Vertex AI"),
    });
  });
});

describe("google-vertex classification client: errors", () => {
  it("maps a rejected token exchange to an upstream 401 (provider_auth_failed)", async () => {
    const fetchImpl = fetchWith(
      () => geminiCall(),
      new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })
    );
    const failure = await client(fetchImpl)(await request()).catch((e) => e);
    expect(failure).toBeInstanceOf(ClassificationUpstreamError);
    expect(failure).toMatchObject({ kind: "http_status", upstreamStatus: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("maps token endpoint outages and network failures", async () => {
    const outage = fetchWith(() => geminiCall(), new Response("{}", { status: 503 }));
    await expect(client(outage)(await request())).rejects.toMatchObject({
      kind: "http_status",
      upstreamStatus: 503,
    });
    clearServiceAccountTokenCache();
    const offline = vi.fn(async () => {
      throw new TypeError("offline");
    });
    await expect(
      createClassificationClients({ fetchImpl: offline as unknown as typeof fetch })[
        "google-vertex"
      ](await request())
    ).rejects.toMatchObject({ kind: "network" });
  });

  it.each(["null", "[]", '"text"', "{}", "not json"])(
    "reports an unusable token response (%s) as malformed_response, not a network error",
    async (body) => {
      const fetchImpl = fetchWith(() => geminiCall(), new Response(body, { status: 200 }));
      const failure = (await client(fetchImpl)(await request()).catch((e) => e)) as Error;
      expect(failure).toBeInstanceOf(ClassificationUpstreamError);
      expect(failure).toMatchObject({ kind: "malformed_response" });
      expect(failure.message).toContain("unusable token response");
      clearServiceAccountTokenCache();
    }
  );

  it.each([401, 403, 404, 429, 500])(
    "reports the model call status %i, never its body",
    async (status) => {
      const fetchImpl = fetchWith(() => new Response("SECRET-BODY", { status }));
      const failure = (await client(fetchImpl)(await request()).catch((e) => e)) as Error;
      expect(failure).toMatchObject({ kind: "http_status", upstreamStatus: status });
      expect(failure.message).not.toContain("SECRET-BODY");
    }
  );

  it("rejects an incomplete stored credential without any request", async () => {
    const fetchImpl = fetchWith(() => geminiCall());
    await expect(
      client(fetchImpl)(await request({}, { serviceAccountJson: "{}" }))
    ).rejects.toMatchObject({ kind: "malformed_response" });
    await expect(
      client(fetchImpl)(await request({}, { project: undefined }))
    ).rejects.toMatchObject({ kind: "malformed_response" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a model id that is not a plain id", async () => {
    const fetchImpl = fetchWith(() => geminiCall());
    await expect(
      client(fetchImpl)(await request({ model: "gemini/../../x" }))
    ).rejects.toMatchObject({ kind: "malformed_response" });
  });
});

describe("toVertexSchema", () => {
  it("upper-cases types, folds null unions into nullable and drops additionalProperties", () => {
    expect(
      toVertexSchema({
        type: "object",
        additionalProperties: false,
        required: ["a"],
        properties: {
          a: { type: ["string", "null"], description: "d" },
          b: { type: "string", enum: ["x", "y"] },
          c: { type: "array", items: { type: "string" } },
        },
      })
    ).toEqual({
      type: "OBJECT",
      required: ["a"],
      properties: {
        a: { type: "STRING", nullable: true, description: "d" },
        b: { type: "STRING", enum: ["x", "y"] },
        c: { type: "ARRAY", items: { type: "STRING" } },
      },
    });
  });

  it("keeps a property that is literally named type or additionalProperties", () => {
    const converted = toVertexSchema({
      type: "object",
      properties: { type: { type: "string" }, additionalProperties: { type: "string" } },
    }) as any;
    expect(Object.keys(converted.properties)).toEqual(["type", "additionalProperties"]);
  });
});
