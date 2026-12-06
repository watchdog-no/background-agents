// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { ProviderConfigureDialog } from "./provider-configure-dialog";

expect.extend(matchers);
afterEach(cleanup);

const connect = vi.fn();
const reconnect = vi.fn();

vi.mock("@/hooks/use-provider-accounts", () => ({
  connectProviderAccount: (...args: unknown[]) => connect(...args),
  reconnectProviderAccount: (...args: unknown[]) => reconnect(...args),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const onClose = vi.fn();
const onSaved = vi.fn();

describe("ProviderConfigureDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connect.mockResolvedValue({});
    reconnect.mockResolvedValue({});
  });

  it("renders the non-secret fields and no secret input", () => {
    render(
      <ProviderConfigureDialog
        provider="google-vertex"
        account={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    );

    expect(screen.getByLabelText("Project ID")).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Location (optional)" })).toHaveTextContent(
      "global"
    );
    expect(screen.getByRole("group", { name: "Billing labels (optional)" })).toBeInTheDocument();
    expect(document.querySelector("textarea, input[type=password]")).toBeNull();
    expect(screen.getByText("Uses credentials provided by the environment.")).toBeInTheDocument();
    expect(screen.queryByText(/warning|cannot be verified|not verifiable/i)).toBeNull();
  });

  it("requires a project and does not post", async () => {
    render(
      <ProviderConfigureDialog
        provider="google-vertex"
        account={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("This field is required.")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });

  it("clears stale errors once the field is edited", async () => {
    render(
      <ProviderConfigureDialog
        provider="google-vertex"
        account={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("This field is required.")).toBeInTheDocument();
    expect(screen.getByLabelText("Project ID")).toHaveAttribute("aria-invalid", "true");

    fireEvent.change(screen.getByLabelText("Project ID"), { target: { value: "my-proj" } });
    expect(screen.queryByText("This field is required.")).toBeNull();
    expect(screen.getByLabelText("Project ID")).not.toHaveAttribute("aria-invalid");

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a name.");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Vertex" } });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("posts the connect payload with a default name, location and labels", async () => {
    render(
      <ProviderConfigureDialog
        provider="google-vertex"
        account={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
    fireEvent.change(screen.getByLabelText("Project ID"), { target: { value: "my-proj" } });
    fireEvent.click(screen.getByRole("button", { name: "Add billing labels entry" }));
    fireEvent.change(screen.getByLabelText("Billing labels key 1"), { target: { value: "team" } });
    fireEvent.change(screen.getByLabelText("Billing labels value 1"), {
      target: { value: "core" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ operation: "create" }));
    expect(connect).toHaveBeenCalledWith({
      provider: "google-vertex",
      displayName: "Application Default Credentials",
      fields: { project: "my-proj", location: "global", labels: { team: "core" } },
    });
  });

  it("rejects an invalid label value client-side", async () => {
    render(
      <ProviderConfigureDialog
        provider="google-vertex"
        account={null}
        onClose={onClose}
        onSaved={onSaved}
      />
    );
    fireEvent.change(screen.getByLabelText("Project ID"), { target: { value: "my-proj" } });
    fireEvent.click(screen.getByRole("button", { name: "Add billing labels entry" }));
    fireEvent.change(screen.getByLabelText("Billing labels key 1"), { target: { value: "team" } });
    fireEvent.change(screen.getByLabelText("Billing labels value 1"), {
      target: { value: "UPPER" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });
});
