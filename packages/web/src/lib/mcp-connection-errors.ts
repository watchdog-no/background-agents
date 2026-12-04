import { formatHttpStatus } from "@/lib/http-status";

const MAX_CODE_LENGTH = 64;

type McpConnectionAction = "connect" | "disconnect";

const CODE_MESSAGES: Record<string, (name: string, verb: McpConnectionAction) => string> = {
  mcp_denied: (name) =>
    `Can't connect ${name} for your account. Ask an administrator to check that ${name} is enabled for personal connections.`,
  mcp_reconnect_required: (name) =>
    `Your connection to ${name} needs to be authorized again. Connect it again, and contact your administrator if it keeps happening.`,
  mcp_unavailable: (name) =>
    `Could not reach ${name}'s authorization service, or it rejected the request. Try again in a moment; if it keeps failing, ask your administrator to check the server.`,
  mcp_registration_rejected: (name) =>
    `${name} refused to register this deployment as a client (for example, it does not allow this redirect URL). This is a restriction on ${name}'s side: ask your administrator to check ${name}'s documentation or contact its provider.`,
  mcp_unsupported: (name) =>
    `${name} can't be connected with the current setup, for example because it uses an unsupported authorization method or this deployment does not use HTTPS. Contact your administrator.`,
  mcp_connection_required: (name) => `Connect ${name} to your account first.`,
  mcp_disconnected: (name) => `${name} is disconnected. Connect it again to continue.`,
};

function statusMessage(status: number, name: string, verb: McpConnectionAction): string {
  switch (status) {
    case 401:
      return "Your session has expired. Sign in again and retry.";
    case 403:
      return `Could not ${verb} ${name}: access was refused (${formatHttpStatus(status)}). Contact your administrator.`;
    case 404:
      return `${name} was not found. It may have been removed; refresh the page and try again.`;
    case 429:
      return "Too many attempts. Wait a moment and try again.";
    default:
      return status >= 500
        ? `Could not ${verb} ${name} because the service is unavailable (${formatHttpStatus(status)}). Try again shortly.`
        : `Could not ${verb} ${name} (${formatHttpStatus(status)}). Contact your administrator.`;
  }
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = JSON.parse(await response.text());
    const code =
      typeof body === "object" && body !== null ? (body as { code?: unknown }).code : null;
    return typeof code === "string" && code ? code.slice(0, MAX_CODE_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The user-facing message for a failed MCP connection request. The body is read only for its
 * `code`; an empty or non-JSON body (for example a gateway error page) falls back to the HTTP
 * status. Request and trace IDs are deliberately not shown to the user.
 */
export async function describeMcpConnectionFailure(
  response: Response,
  { serverName, action }: { serverName: string; action: McpConnectionAction }
): Promise<string> {
  const code = await readErrorCode(response);
  // Own properties only: a code such as "__proto__" or "toString" must reach the unknown-code fallback.
  const known = code && Object.hasOwn(CODE_MESSAGES, code) ? CODE_MESSAGES[code] : undefined;
  const message = known
    ? known(serverName, action)
    : code
      ? `Could not ${action} ${serverName}: unexpected error "${code}" (${formatHttpStatus(response.status)}).`
      : statusMessage(response.status, serverName, action);
  return message;
}
