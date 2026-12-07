// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import {
  getModelProvider,
  type ModelProviderDefinition,
} from "@open-inspect/shared/model-providers";
import { ProviderApiKeyDialog } from "./provider-api-key-dialog";

expect.extend(matchers);
afterEach(cleanup);

const connect = vi.fn();
const update = vi.fn();
const verify = vi.fn();

vi.mock("@/hooks/use-model-providers", () => ({
  addProviderApiKey: (...args: unknown[]) => connect(...args),
  updateProviderApiKey: (...args: unknown[]) => update(...args),
  verifyProviderApiKey: (...args: unknown[]) => verify(...args),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const noop = getModelProvider("noop") as ModelProviderDefinition;
const onClose = vi.fn();
const onSaved = vi.fn();

const KEY_ID = "k".repeat(32);
const configured = {
  id: KEY_ID,
  fields: {
    NOOP_API_KEY: { kind: "secret" as const, set: true, last4: "1234" },
    project: { kind: "value" as const, value: "my-project" },
    region: { kind: "value" as const, value: "mars" },
    labels: { kind: "value" as const, value: { team: "core" } },
  },
};

function renderDialog(status: Parameters<typeof ProviderApiKeyDialog>[0]["status"] = null) {
  return render(
    <ProviderApiKeyDialog provider={noop} status={status} onClose={onClose} onSaved={onSaved} />
  );
}

describe("ProviderApiKeyDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    connect.mockResolvedValue({});
    update.mockResolvedValue({});
    verify.mockResolvedValue({ ok: true });
  });

  it("renders a control for every field type", () => {
    renderDialog();

    expect(screen.getByLabelText("API key")).toHaveAttribute("type", "password");
    expect(screen.getByRole("combobox", { name: "Region (optional)" })).toHaveTextContent("local");
    expect(screen.getByRole("group", { name: "Labels (optional)" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add labels entry" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Connect Noop (test) API key" })).toBeInTheDocument();
  });

  it("renders a multiline secret as a textarea", () => {
    const vertex: ModelProviderDefinition = {
      ...noop,
      apiKey: {
        fields: [
          { name: "SA_JSON", label: "Service account JSON", type: "secret", multiline: true },
        ],
      },
    };
    render(
      <ProviderApiKeyDialog provider={vertex} status={null} onClose={onClose} onSaved={onSaved} />
    );
    expect(screen.getByLabelText("Service account JSON").tagName).toBe("TEXTAREA");
  });

  it("renders the Vertex service account form with its noun, textarea, select and labels", () => {
    const vertex = getModelProvider("google-vertex") as ModelProviderDefinition;
    render(
      <ProviderApiKeyDialog provider={vertex} status={null} onClose={onClose} onSaved={onSaved} />
    );

    expect(
      screen.getByRole("dialog", { name: "Connect Google Vertex AI service account" })
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Service account JSON").tagName).toBe("TEXTAREA");
    expect(
      screen.getByText("The key file of a service account with the Vertex AI User role.")
    ).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Location (optional)" })).toHaveTextContent(
      "global"
    );
    expect(screen.getByRole("group", { name: "Billing labels (optional)" })).toBeInTheDocument();
    expect(screen.queryByText(/API key/)).toBeNull();
  });

  it("renders the Amazon Bedrock API key form with the region select", () => {
    const bedrock = getModelProvider("amazon-bedrock") as ModelProviderDefinition;
    render(
      <ProviderApiKeyDialog provider={bedrock} status={null} onClose={onClose} onSaved={onSaved} />
    );

    expect(
      screen.getByRole("dialog", { name: "Connect Amazon Bedrock API key" })
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Bedrock API key")).toHaveAttribute("type", "password");
    expect(screen.getByRole("combobox", { name: "AWS region" })).toHaveTextContent("us-east-1");
  });

  it("still reads API key for other providers", () => {
    renderDialog();
    expect(screen.getByRole("dialog", { name: "Connect Noop (test) API key" })).toBeInTheDocument();
  });

  it("requires the secret when connecting and does not call the server", async () => {
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("This field is required.")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });

  it("connects with only the filled fields", async () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk-secret" } });
    fireEvent.change(screen.getByLabelText("Project (optional)"), { target: { value: "p1" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(connect).toHaveBeenCalledWith("noop", {
      NOOP_API_KEY: "sk-secret",
      project: "p1",
      region: "local",
    });
  });

  it("prefills edit mode and omits an untouched secret from the update", async () => {
    renderDialog(configured);

    const secret = screen.getByLabelText("API key");
    expect(secret).toHaveValue("");
    expect(secret).toHaveAttribute("placeholder", "Unchanged (••••1234)");
    expect(screen.getByLabelText("Project (optional)")).toHaveValue("my-project");
    expect(screen.getByLabelText("Region (custom value)")).toHaveValue("mars");
    expect(screen.getByLabelText("Labels key 1")).toHaveValue("team");

    fireEvent.change(screen.getByLabelText("Project (optional)"), { target: { value: "p2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(update).toHaveBeenCalledWith("noop", KEY_ID, {
      project: "p2",
      region: "mars",
      labels: { team: "core" },
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it("sends an empty string to clear a stored optional text field", async () => {
    renderDialog(configured);
    fireEvent.change(screen.getByLabelText("Project (optional)"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toMatchObject({ project: "" });
    expect(update.mock.calls[0][2]).not.toHaveProperty("NOOP_API_KEY");
  });

  it("sends a typed secret in edit mode", async () => {
    renderDialog(configured);
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "rotated" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toMatchObject({ NOOP_API_KEY: "rotated" });
  });

  it("adds and removes key/value rows and clears a stored list with an empty string", async () => {
    renderDialog(configured);

    fireEvent.click(screen.getByRole("button", { name: "Add labels entry" }));
    expect(screen.getByLabelText("Labels key 2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove Labels entry 2" }));
    expect(screen.queryByLabelText("Labels key 2")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove Labels entry 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    expect(update.mock.calls[0][2]).toMatchObject({ labels: "" });
  });

  it("shows a validation error for an invalid key and a duplicate key", async () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk" } });
    fireEvent.click(screen.getByRole("button", { name: "Add labels entry" }));
    fireEvent.change(screen.getByLabelText("Labels key 1"), {
      target: { value: "Bad Key" },
    });
    fireEvent.change(screen.getByLabelText("Labels value 1"), {
      target: { value: "v" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Invalid key: Bad Key")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Labels key 1"), {
      target: { value: "team" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add labels entry" }));
    fireEvent.change(screen.getByLabelText("Labels key 2"), {
      target: { value: "team" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Duplicate key: team")).toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
  });

  it("verifies a stored key by id with the edited fields", async () => {
    renderDialog(configured);
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(verify).toHaveBeenCalled());
    expect(verify).toHaveBeenCalledWith("noop", { keyId: KEY_ID, fields: expect.any(Object) });
  });

  it("shows the server error and keeps the dialog open", async () => {
    connect.mockRejectedValue(new Error("Key rejected by provider"));
    renderDialog();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Key rejected by provider");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("verifies the current fields and reports the result", async () => {
    verify.mockResolvedValue({ ok: false, error: "bad credentials" });
    renderDialog();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "sk" } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Verification failed: bad credentials"
    );
    expect(verify).toHaveBeenCalledWith("noop", {
      keyId: undefined,
      fields: { NOOP_API_KEY: "sk", region: "local" },
    });
    expect(connect).not.toHaveBeenCalled();

    verify.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Verified"));
  });
});
