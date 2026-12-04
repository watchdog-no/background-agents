import { DEFAULT_MODEL } from "@open-inspect/shared/models";
import { FIXTURE_REPOSITORY } from "./github-fixture";
import { waitFor } from "./process";
import type { Persona, Scenario } from "./ready";

export type PreviewRequest = (
  path: string,
  init?: { method?: string; body?: unknown; persona?: Persona }
) => Promise<Response>;

export async function expectJson<T>(response: Response): Promise<T> {
  if (!response.ok)
    throw new Error(
      `Request failed: ${response.status} ${new URL(response.url || "http://preview").pathname}`
    );
  return response.json() as Promise<T>;
}

/**
 * Sessions refuse a model whose provider has no stored API key, though the sandbox stand-in never
 * calls a provider. Connecting each provider the picker offers lets every model start a turn.
 */
const INERT_PROVIDER_API_KEYS = {
  anthropic: { ANTHROPIC_API_KEY: "preview-inert-anthropic-key" },
  openai: { OPENAI_API_KEY: "preview-inert-openai-key" },
  xai: { XAI_API_KEY: "preview-inert-xai-key" },
};

export async function populateScenario(
  scenario: Scenario,
  request: PreviewRequest
): Promise<Record<string, string>> {
  const aliases: Record<string, string> = { fixtureRepository: FIXTURE_REPOSITORY.full_name };
  for (const [provider, fields] of Object.entries(INERT_PROVIDER_API_KEYS)) {
    await expectJson(
      await request(`/model-providers/${provider}/api-keys`, {
        method: "POST",
        body: { fields },
        persona: "owner",
      })
    );
  }
  await expectJson(await request("/repos"));
  await expectJson(await request(`/repos/${FIXTURE_REPOSITORY.full_name}/branches`));
  if (scenario === "empty") return aliases;
  const created = await expectJson<{ sessionId: string }>(
    await request("/sessions", {
      method: "POST",
      body: {
        name: "Preview conversation",
        repoOwner: "preview-org",
        repoName: "preview-app",
        model: DEFAULT_MODEL,
      },
    })
  );
  aliases.completedSession = created.sessionId;
  const prompt = await expectJson<{ messageId: string }>(
    await request(`/sessions/${created.sessionId}/prompt`, {
      method: "POST",
      body: { content: "Show me a verified preview conversation." },
    })
  );
  aliases.completedMessage = prompt.messageId;
  await waitFor("persisted preview completion", async () => {
    const data = await expectJson<{ messages: Array<{ id: string; status: string }> }>(
      await request(`/sessions/${created.sessionId}/messages`)
    );
    return (
      data.messages?.some(
        (message) => message.id === prompt.messageId && message.status === "completed"
      ) || false
    );
  });
  return aliases;
}
