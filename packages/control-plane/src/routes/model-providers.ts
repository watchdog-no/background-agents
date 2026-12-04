/**
 * Read-only model provider connection status.
 */

import { Hono } from "hono";
import { createLogger } from "../logger";
import {
  getModelProviderConnectionStatuses,
  getModelProviderConnectionStatusesWithFields,
} from "../model-providers/connection-status";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { GITHUB_USER_OR_SERVICE_ROUTE, activeGlobal, error, json } from "./shared";

const logger = createLogger("router:model-providers");

export const modelProviderRoutes = new Hono<ControlPlaneHonoEnv>();

// Same audience as GET /model-preferences: anyone who may see which models are
// enabled may see which providers can serve them. Per-field key details (masked secrets, non-secret
// values) are limited to callers who may read provider accounts.
modelProviderRoutes.get(
  "/model-providers",
  admit({
    ...GITHUB_USER_OR_SERVICE_ROUTE,
    authorization: activeGlobal({
      actorlessGrants: [{ service: "slack-bot" }, { service: "github-bot" }],
    }),
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (_request, env, _params, ctx) => {
      try {
        const canReadFields =
          ctx.authorization?.permissions.includes("provider_accounts.read") ?? false;
        const providers = canReadFields
          ? await getModelProviderConnectionStatusesWithFields(ctx.db, env)
          : await getModelProviderConnectionStatuses(ctx.db, env);
        return json({ providers });
      } catch (e) {
        logger.error("Failed to get model provider status", {
          error: e instanceof Error ? e.message : String(e),
          request_id: ctx.request_id,
          trace_id: ctx.trace_id,
        });
        return error("Model provider status unavailable", 503);
      }
    })
);
