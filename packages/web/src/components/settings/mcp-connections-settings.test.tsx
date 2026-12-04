// @vitest-environment jsdom
import { afterEach, it, expect, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { McpConnectionsSettings } from "./mcp-connections-settings";
const state = vi.hoisted(() => ({
  fetch: vi.fn(),
  mutate: vi.fn(),
  status: "connected",
  enabled: false,
}));
vi.mock("swr", () => ({
  default: () => ({
    data: {
      connections: [
        {
          serverId: "example",
          name: "Example",
          enabled: state.enabled,
          authMode: "user_oauth",
          status: state.status,
        },
      ],
    },
    mutate: state.mutate,
  }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: state.fetch }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.status = "connected";
  state.enabled = false;
});
it("lets an owner clear an abandoned OAuth reservation even after the server is disabled", async () => {
  state.status = "reconnect_required";
  state.fetch.mockResolvedValue(new Response("{}"));
  render(<McpConnectionsSettings />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(state.mutate).toHaveBeenCalledOnce());
  expect(state.fetch).toHaveBeenCalledWith("/api/mcp-connections/example", { method: "DELETE" });
});
it("allows self-disconnect even after an administrator disables the server", async () => {
  state.fetch.mockResolvedValue(new Response("{}"));
  render(<McpConnectionsSettings />);
  expect((screen.getByRole("button", { name: "Reconnect" }) as HTMLButtonElement).disabled).toBe(
    true
  );
  await userEvent.setup().click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(state.mutate).toHaveBeenCalledOnce());
  expect(state.fetch).toHaveBeenCalledWith("/api/mcp-connections/example", { method: "DELETE" });
  expect(screen.getByText(/session outputs remain shared/)).toBeTruthy();
});

async function connectAndGetToast(response: Response): Promise<string> {
  state.status = "not_connected";
  state.enabled = true;
  state.fetch.mockResolvedValue(response);
  render(<McpConnectionsSettings />);
  await userEvent.setup().click(screen.getByRole("button", { name: "Connect" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(state.fetch).toHaveBeenCalledWith("/api/mcp-connections/example/connect", {
    method: "POST",
  });
  return vi.mocked(toast.error).mock.calls[0]![0] as string;
}

it.each([
  ["mcp_denied", /^Can't connect Example for your account/],
  ["mcp_reconnect_required", /connection to Example needs to be authorized again/],
  ["mcp_unavailable", /^Could not reach Example's authorization service/],
  ["mcp_registration_rejected", /^Example refused to register this deployment as a client/],
  ["mcp_unsupported", /Example can't be connected with the current setup/],
  ["mcp_connection_required", /Connect Example to your account first/],
  ["mcp_disconnected", /Example is disconnected/],
])("explains %s when starting a connection fails", async (code, expected) => {
  const message = await connectAndGetToast(
    Response.json({ error: code, code }, { status: 403, headers: { "x-request-id": "req-1" } })
  );
  expect(message).toMatch(expected);
  expect(message).not.toContain("req-1");
});

it("names an unknown code and its HTTP status", async () => {
  const message = await connectAndGetToast(
    Response.json({ error: "mcp_new_thing", code: "mcp_new_thing" }, { status: 409 })
  );
  expect(message).toContain("mcp_new_thing");
  expect(message).toContain("HTTP 409 Conflict");
  expect(message).not.toContain("Request ID");
});

it.each(["__proto__", "toString", "constructor"])(
  "treats the inherited property name %s as an unknown code",
  async (code) => {
    const message = await connectAndGetToast(Response.json({ error: code, code }, { status: 409 }));
    expect(message).toContain(`unexpected error "${code}"`);
    expect(message).toContain("HTTP 409 Conflict");
  }
);

it("falls back to the status when the body is empty", async () => {
  const message = await connectAndGetToast(
    new Response(null, { status: 403, headers: { "x-request-id": "3cc69483" } })
  );
  expect(message).toContain("Could not connect Example: access was refused (HTTP 403 Forbidden)");
  expect(message).not.toContain("3cc69483");
  expect(message).not.toContain("Connection unavailable");
});

it("falls back to the status when the body is not JSON", async () => {
  const message = await connectAndGetToast(
    new Response("<html>Forbidden</html>", {
      status: 502,
      headers: { "Content-Type": "text/html", "x-request-id": "req-2" },
    })
  );
  expect(message).toContain("HTTP 502 Bad Gateway");
  expect(message).not.toContain("req-2");
});

it("ignores a JSON body without a string code", async () => {
  const message = await connectAndGetToast(
    Response.json({ error: "Unexpected response from control plane" }, { status: 401 })
  );
  expect(message).toContain("session has expired");
});
