/**
 * Bot-only classify routes: `POST /integrations/{slack,linear}/classify`. Each admits only its own
 * bot. The body carries the prompt only; the integration fixes the tool, and its settings choose
 * the model and the credential.
 */

import { Hono } from "hono";
import {
  CLASSIFICATION_INTEGRATION_IDS,
  MAX_CLASSIFICATION_PROMPT_CHARS,
  classificationRoutePath,
  classifyRequestSchema,
  type ClassificationIntegrationId,
} from "@open-inspect/shared/classification";
import { classifyForIntegration } from "../classification/service";
import { createLogger } from "../logger";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import type { Env } from "../types";
import { bodyIssue, parseJsonBody } from "./body";
import { json, serviceAuthorized, type RequestContext } from "./shared";

const logger = createLogger("router:integration-classify");

async function handleClassify(
  integration: ClassificationIntegrationId,
  request: Request,
  env: Env,
  ctx: RequestContext
): Promise<Response> {
  const raw = await parseJsonBody(request);
  if (raw instanceof Response) {
    return json({ error: "Invalid JSON body", code: "invalid_request" }, 400);
  }
  const body = classifyRequestSchema.safeParse(raw);
  if (!body.success) {
    const prompt = (raw as { prompt?: unknown } | null)?.prompt;
    if (typeof prompt === "string" && prompt.length > MAX_CLASSIFICATION_PROMPT_CHARS) {
      // Not silent: the bot falls back to asking the user on every message until the prompt fits.
      logger.warn("classification.prompt_too_large", {
        event: "classification.prompt_too_large",
        integration,
        prompt_chars: prompt.length,
        max_prompt_chars: MAX_CLASSIFICATION_PROMPT_CHARS,
        request_id: ctx.request_id,
        trace_id: ctx.trace_id,
      });
    }
    return json({ error: bodyIssue(body.error), code: "invalid_request" }, 400);
  }

  const result = await classifyForIntegration(
    { db: ctx.db, env, traceId: ctx.trace_id },
    integration,
    body.data.prompt
  );
  if (!result.ok) {
    return json(
      {
        error: result.error,
        code: result.code,
        ...(result.provider ? { provider: result.provider } : {}),
      },
      result.status
    );
  }
  return json({ output: result.output, provider: result.provider, model: result.model });
}

export const integrationClassifyRoutes = new Hono<ControlPlaneHonoEnv>();
for (const integration of CLASSIFICATION_INTEGRATION_IDS) {
  integrationClassifyRoutes.post(
    classificationRoutePath(integration),
    admit({
      authentication: { kind: "service" },
      supportedScmProviders: "all",
      cacheControl: "private, no-store",
      authorization: serviceAuthorized(`${integration}-bot`),
    }),
    (c) =>
      dispatch(c, async (request, env, _params, ctx) =>
        handleClassify(integration, request, env, ctx)
      )
  );
}
