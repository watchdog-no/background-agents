/**
 * One-time admin endpoint that moves provider API keys defined as scoped secrets into the
 * provider store.
 */

import { Hono } from "hono";
import { z } from "zod";
import { migrateProviderSecrets } from "../model-providers/migrate-secrets";
import { admit, dispatch } from "../routing/admit";
import type { ControlPlaneHonoEnv } from "../routing/hono-env";
import { parseQuery } from "./query";
import {
  error,
  json,
  permissionRequirement,
  requireAll,
  SCM_AGNOSTIC_HUMAN_USER_ROUTE,
} from "./shared";

const migrateQuerySchema = z.strictObject({
  dryRun: z.enum(["true", "false"]).optional(),
});

export const modelProviderSecretMigrationRoutes = new Hono<ControlPlaneHonoEnv>();

// Reads and deletes secrets at every scope and writes provider credentials, so it needs both
// permissions. Human sessions only.
modelProviderSecretMigrationRoutes.post(
  "/admin/model-providers/migrate-secrets",
  admit({
    ...SCM_AGNOSTIC_HUMAN_USER_ROUTE,
    authorization: requireAll(
      permissionRequirement("global_secrets.manage"),
      permissionRequirement("provider_accounts.manage")
    ),
    cacheControl: "private, no-store",
  }),
  (c) =>
    dispatch(c, async (request, env, _params, ctx) => {
      const query = parseQuery(request, migrateQuerySchema);
      if (query instanceof Response) return query;
      if (!env.REPO_SECRETS_ENCRYPTION_KEY) return error("Secrets storage is not configured", 500);
      const report = await migrateProviderSecrets({
        db: ctx.db,
        env,
        encryptionKey: env.REPO_SECRETS_ENCRYPTION_KEY,
        actor: { userId: ctx.principal.userId },
        dryRun: query.dryRun === "true",
      });
      return json(report);
    })
);
