// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import { SWRConfig } from "swr";
import type { IntegrationConfigurationStatus } from "@open-inspect/shared/types/integrations";
import { IntegrationsSettings } from "./integrations-settings";

expect.extend(matchers);

afterEach(() => {
  cleanup();
});

describe("IntegrationsSettings", () => {
  it("does not list sandbox settings as a dedicated integration", () => {
    const { container } = render(<IntegrationsSettings />);

    expect(container.querySelector('a[href="/settings/integrations/sandbox"]')).toBeNull();
    expect(screen.getByRole("link", { name: /github bot/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /linear agent/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /code server/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /vnc desktop/i })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /slack/i })).toBeInTheDocument();
  });

  function renderWithStatuses(statuses: Record<string, IntegrationConfigurationStatus>) {
    const fallback = Object.fromEntries(
      Object.entries(statuses).map(([id, status]) => [
        `/api/integration-settings/${id}`,
        { integrationId: id, settings: null, status },
      ])
    );
    return render(
      <SWRConfig
        value={{ provider: () => new Map(), fallback, fetcher: () => new Promise(() => {}) }}
      >
        <IntegrationsSettings />
      </SWRConfig>
    );
  }

  const notConfigured: IntegrationConfigurationStatus = {
    configured: false,
    botDeployed: true,
    issues: [{ code: "classification_not_configured", message: "No classification model is set." }],
  };

  it("badges Slack and Linear when they are not configured", () => {
    renderWithStatuses({ slack: notConfigured, linear: notConfigured });

    expect(
      within(screen.getByRole("link", { name: /slack/i })).getByText("Not configured")
    ).toHaveAttribute("title", "No classification model is set.");
    expect(
      within(screen.getByRole("link", { name: /linear agent/i })).getByText("Not configured")
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("link", { name: /github bot/i })).queryByText("Not configured")
    ).not.toBeInTheDocument();
  });

  it("hides the badge when the bot is not deployed or the integration is configured", () => {
    renderWithStatuses({
      slack: { ...notConfigured, botDeployed: false },
      linear: { configured: true, botDeployed: true, issues: [] },
    });

    expect(screen.queryByText("Not configured")).not.toBeInTheDocument();
  });
});
