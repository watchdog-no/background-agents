// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import userEvent from "@testing-library/user-event";
import type { MigrationReport } from "@open-inspect/shared/model-providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MigrationsSettings } from "./migrations-settings";

expect.extend(matchers);

const mocks = vi.hoisted(() => ({ migrateProviderSecrets: vi.fn() }));
vi.mock("@/hooks/use-model-providers", () => ({
  migrateProviderSecrets: mocks.migrateProviderSecrets,
}));

afterEach(() => {
  cleanup();
  mocks.migrateProviderSecrets.mockReset();
});

const emptyReport: MigrationReport = {
  dryRun: true,
  migrated: [],
  skipped: [],
  conflicts: [],
  deleted: [],
  leftovers: [],
};

const fullReport: MigrationReport = {
  dryRun: true,
  migrated: [
    {
      provider: "anthropic",
      sources: [
        { envVar: "ANTHROPIC_API_KEY", scope: { kind: "global" } },
        { envVar: "ANTHROPIC_BASE_URL", scope: { kind: "team", id: "t1" } },
      ],
    },
  ],
  skipped: [
    { provider: "openai", reason: "already_configured" },
    { provider: "deepseek", reason: "incomplete" },
    { provider: "xai", reason: "write_failed" },
    { provider: "opencode", reason: "decrypt_failed" },
  ],
  conflicts: [
    {
      provider: "opencode-go",
      envVar: "OPENCODE_API_KEY",
      scopes: [
        { kind: "repo", id: "acme/web" },
        { kind: "environment", id: "env-1" },
      ],
    },
  ],
  deleted: [{ scope: { kind: "global" }, key: "ANTHROPIC_API_KEY" }],
  leftovers: [{ scope: { kind: "team", id: "t2" }, key: "ANTHROPIC_API_KEY" }],
};

describe("MigrationsSettings", () => {
  it("renders the heading and both actions without a report", () => {
    render(<MigrationsSettings />);
    expect(screen.getByRole("heading", { name: "Migrations" })).toBeInTheDocument();
    expect(screen.getByText("Provider API keys from secrets")).toBeInTheDocument();
    expect(screen.getByText(/ANTHROPIC_API_KEY/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Run migration" })).toBeEnabled();
    expect(screen.queryByLabelText("Migration report")).not.toBeInTheDocument();
  });

  it("previews with dryRun and renders the report", async () => {
    mocks.migrateProviderSecrets.mockResolvedValue(fullReport);
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(mocks.migrateProviderSecrets).toHaveBeenCalledWith({ dryRun: true });
    expect(await screen.findByText("Preview: nothing was changed.")).toBeInTheDocument();
    expect(
      screen.getByText("Anthropic: ANTHROPIC_API_KEY from global, ANTHROPIC_BASE_URL from team t1")
    ).toBeInTheDocument();
    expect(screen.getByText("OpenAI: already has an API key")).toBeInTheDocument();
    expect(screen.getByText("DeepSeek: missing required fields")).toBeInTheDocument();
    expect(screen.getByText(/xAI: could not be saved/)).toBeInTheDocument();
    expect(screen.getByText(/could not be decrypted/)).toBeInTheDocument();
    expect(
      screen.getByText(/OPENCODE_API_KEY has different values in repository acme\/web/)
    ).toBeInTheDocument();
    expect(screen.getByText("Would delete")).toBeInTheDocument();
    expect(screen.getByText("ANTHROPIC_API_KEY (global)")).toBeInTheDocument();
    expect(
      screen.getByText("ANTHROPIC_API_KEY (team t2): kept, ignored at runtime")
    ).toBeInTheDocument();
  });

  const subscriptionReport: MigrationReport = {
    ...emptyReport,
    conflicts: [
      {
        provider: "openai",
        envVar: "OPENAI_API_KEY",
        scopes: [{ kind: "repo", id: "acme/web" }],
      },
    ],
    deleted: [
      { scope: { kind: "global" }, key: "OPENAI_OAUTH_REFRESH_TOKEN" },
      { scope: { kind: "global" }, key: "OPENAI_OAUTH_ACCOUNT_ID" },
    ],
    leftovers: [
      { scope: { kind: "repo", id: "acme/web" }, key: "OPENAI_OAUTH_REFRESH_TOKEN" },
      { scope: { kind: "environment", id: "env-1" }, key: "OPENAI_OAUTH_ACCESS_TOKEN" },
    ],
    subscriptions: [
      { provider: "openai", outcome: "migrated" },
      { provider: "xai", outcome: "connect_failed" },
    ],
  };

  it("previews legacy OAuth subscriptions, conflicts and scoped secrets left in place", async () => {
    mocks.migrateProviderSecrets.mockResolvedValue(subscriptionReport);
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(
      await screen.findByText("Subscription accounts from legacy OAuth secrets")
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "OpenAI: would be connected as a subscription account, then its secrets deleted"
      )
    ).toBeInTheDocument();
    expect(
      screen.getByText(/xAI: the refresh token was refused; secrets kept/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/OPENAI_API_KEY has different values in repository acme\/web/)
    ).toBeInTheDocument();
    expect(screen.getByText("Would delete")).toBeInTheDocument();
    expect(screen.getByText("OPENAI_OAUTH_REFRESH_TOKEN (global)")).toBeInTheDocument();
    expect(
      screen.getByText(/OPENAI_OAUTH_REFRESH_TOKEN \(repository acme\/web\): not migrated/)
    ).toBeInTheDocument();
    expect(
      screen.getByText(/OPENAI_OAUTH_ACCESS_TOKEN \(environment env-1\): not migrated/)
    ).toBeInTheDocument();
  });

  it("reports connected subscription accounts after a real run", async () => {
    mocks.migrateProviderSecrets.mockResolvedValue({
      ...emptyReport,
      dryRun: false,
      subscriptions: [
        { provider: "openai", outcome: "migrated" },
        { provider: "xai", outcome: "already_connected" },
      ],
    });
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Run migration" }));
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(
      Array.from(confirm.querySelectorAll("button")).find(
        (button) => button.textContent === "Run migration"
      )!
    );

    expect(await screen.findByText("Migration complete.")).toBeInTheDocument();
    expect(
      screen.getByText("OpenAI: connected as a subscription account; its secrets were deleted")
    ).toBeInTheDocument();
    expect(
      screen.getByText("xAI: already has a subscription account; secrets left in place")
    ).toBeInTheDocument();
    expect(screen.queryByText("Nothing to migrate.")).not.toBeInTheDocument();
  });

  it("requires confirmation before running without dryRun", async () => {
    mocks.migrateProviderSecrets.mockResolvedValue({ ...fullReport, dryRun: false });
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Run migration" }));

    expect(mocks.migrateProviderSecrets).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.migrateProviderSecrets).not.toHaveBeenCalled();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());

    await userEvent.click(screen.getByRole("button", { name: "Run migration" }));
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(
      Array.from(confirm.querySelectorAll("button")).find(
        (button) => button.textContent === "Run migration"
      )!
    );

    expect(mocks.migrateProviderSecrets).toHaveBeenCalledWith({ dryRun: false });
    expect(await screen.findByText("Migration complete.")).toBeInTheDocument();
    expect(screen.getByText("Deleted")).toBeInTheDocument();
  });

  it("shows an empty state when there is nothing to migrate", async () => {
    mocks.migrateProviderSecrets.mockResolvedValue(emptyReport);
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByText("Nothing to migrate.")).toBeInTheDocument();
  });

  it("disables both buttons while a request is in flight", async () => {
    let resolve!: (report: MigrationReport) => void;
    mocks.migrateProviderSecrets.mockReturnValue(
      new Promise<MigrationReport>((r) => {
        resolve = r;
      })
    );
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(screen.getByRole("button", { name: "Previewing..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run migration" })).toBeDisabled();
    resolve(emptyReport);
    expect(await screen.findByText("Nothing to migrate.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
  });

  it("shows API errors inline", async () => {
    mocks.migrateProviderSecrets.mockRejectedValue(new Error("Forbidden"));
    render(<MigrationsSettings />);
    await userEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Forbidden");
    expect(screen.getByRole("button", { name: "Preview" })).toBeEnabled();
  });
});
