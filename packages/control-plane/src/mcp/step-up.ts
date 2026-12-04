/**
 * Step-up for the hosted MCP server: asking a client signed in with OAuth to sign in again for the
 * permissions a tool call needs, before the call runs and fails without them.
 */

import type { PermissionId } from "@open-inspect/shared/rbac";
import {
  personalAccessTokenPolicyAllows,
  withGrantPrerequisites,
} from "@open-inspect/shared/types/personal-access-tokens";
import { AuthorizationService } from "../authorization/service";
import { PersonalAccessTokenStore } from "../db/personal-access-tokens";
import type { SqlDatabase } from "../db/sql-database";
import { json } from "../http/responses";
import type { ControlPlaneClient } from "../mcp-tools/client";
import { TOOLS } from "../mcp-tools/tools";
import { bearerChallenge, type OAuthEndpoints, type OAuthPolicy } from "../oauth/server";
import type { PersonalAccessTokenPrincipal } from "../routes/shared";

/** What step-up examines of one `/mcp` request. */
export interface StepUpContext {
  /** The request's parsed JSON-RPC message. */
  readonly message: unknown;
  readonly principal: PersonalAccessTokenPrincipal;
  /** The deployment's OAuth URLs while sign-in is available; null when it is not. */
  readonly endpoints: OAuthEndpoints | null;
  readonly policy: OAuthPolicy;
  readonly db: SqlDatabase;
  /** The tools' client, carrying the caller's own token, for looking up what a call targets. */
  readonly client: ControlPlaneClient;
}

/**
 * The step-up challenge for a tool call the token lacks permissions for, or null to let the call
 * run and fail with the permission it lacks.
 *
 * Only a token issued through OAuth sign-in is challenged: its client can sign the user in again
 * for more. A token pasted into a client's configuration is not, since that client has nothing to
 * sign in with, and some refuse to connect at all after a challenge. Nor is a token whose owner
 * could not grant what is missing (they do not hold it, or the policy does not allow it), which
 * would only send the user round the same refusal again.
 *
 * The challenge names everything the token should hold, its grant and what the call needs, since a
 * client may not carry an earlier step-up's scopes into the next. A call that only prepares for
 * another (finding where a session can start) also names what that one needs, where the user can
 * grant it, so the two take one sign-in.
 *
 * The challenge also marks the token: a sign-in from the same app within the window that grants a
 * write replaces it, if it is the only one of that app's tokens marked then. With two or more
 * marked, which device is signing in is unknown and none is replaced (OAuth carries nothing from
 * the challenge to the sign-in).
 */
export async function stepUpChallenge(context: StepUpContext): Promise<Response | null> {
  const { principal, endpoints, policy } = context;
  if (endpoints === null || principal.oauthClientId === undefined) return null;
  const call = toolCallOf(context.message);
  if (call === null) return null;
  const tool = TOOLS.find((candidate) => candidate.name === call.name);
  if (!tool) return null;
  // A call with invalid arguments would fail whatever the token held: it gets the tool's own
  // error, not a sign-in that ends at the same failure.
  const needs = await tool.needs(context.client, call.arguments, principal.grant);
  if (needs === null) return null;
  const missing = needs.needed.filter((permission) => !principal.grant.includes(permission));
  const lookUp = needs.lookUp.filter((permission) => !principal.grant.includes(permission));
  if (missing.length === 0 && lookUp.length === 0) return null;
  let held: readonly PermissionId[];
  try {
    held = (await new AuthorizationService(context.db).getEffectiveAuthorization(principal.userId))
      .permissions;
  } catch {
    // An owner without a role holds nothing; the route the tool calls refuses them as usual.
    return null;
  }
  const grantableNow = (permission: PermissionId) =>
    held.includes(permission) && personalAccessTokenPolicyAllows(policy, permission);
  if (!missing.every(grantableNow)) return null;
  // What would let the next call look further is asked for only where the user can grant it.
  const asked = [...missing, ...lookUp.filter(grantableNow)];
  if (asked.length === 0) return null;
  // Now that the user is signing in again anyway, what the call prepares for, so the next step
  // does not need another sign-in.
  const alongside = (needs.alongside ?? []).filter(grantableNow);
  const scope = withGrantPrerequisites([
    ...principal.grant,
    ...needs.needed,
    ...asked,
    ...alongside,
  ]).filter((permission) => personalAccessTokenPolicyAllows(policy, permission));
  // Marks this token as the one asking, for the sign-in this starts (see STEP_UP_REPLACEMENT_WINDOW_MS).
  await new PersonalAccessTokenStore(context.db).recordStepUpRequest(principal.tokenId, Date.now());
  const response = json(
    {
      error: "insufficient_scope",
      error_description: `${tool.name} needs ${asked.join(", ")}, which this connection was not granted`,
    },
    403
  );
  response.headers.set(
    "WWW-Authenticate",
    bearerChallenge(endpoints, { error: "insufficient_scope", scope })
  );
  return response;
}

/**
 * Whether a JSON-RPC id is one an MCP request may carry: a string or an integer. MCP, unlike
 * JSON-RPC itself, does not allow null, and a message without an id is a notification.
 */
function isRequestId(id: unknown): boolean {
  return typeof id === "string" || Number.isSafeInteger(id);
}

/** The tool a `tools/call` request names, with its arguments; null for any other message. */
export function toolCallOf(message: unknown): { name: string; arguments: unknown } | null {
  if (typeof message !== "object" || message === null) return null;
  const { jsonrpc, id, method, params } = message as {
    jsonrpc?: unknown;
    id?: unknown;
    method?: unknown;
    params?: unknown;
  };
  // Only a well-formed JSON-RPC 2.0 request is a tool call; anything else is the MCP handler's to
  // refuse.
  if (jsonrpc !== "2.0" || !isRequestId(id) || method !== "tools/call") return null;
  if (typeof params !== "object" || params === null) return null;
  const { name, arguments: args } = params as { name?: unknown; arguments?: unknown };
  return typeof name === "string" ? { name, arguments: args ?? {} } : null;
}
