// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { ModelCategory, ValidModel } from "@open-inspect/shared/models";
import { ModelReasoningSelector } from "./model-reasoning-selector";

const mocks = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/hooks/use-media-query", () => ({ useIsMobile: () => mocks.isMobile }));

expect.extend(matchers);

afterEach(() => {
  cleanup();
  mocks.isMobile = false;
});

const items = [
  {
    category: "Anthropic",
    models: [
      {
        id: "anthropic/claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        description: "Balanced, fast coding",
      },
    ],
  },
  {
    category: "OpenAI",
    models: [
      {
        id: "openai/gpt-5.6-sol",
        name: "GPT 5.6 Sol",
        description: "Frontier model",
      },
      {
        id: "openai/gpt-5.5",
        name: "GPT 5.5",
        description: "Latest flagship model",
      },
    ],
  },
  {
    category: "xAI",
    models: [
      {
        id: "xai/grok-4.6",
        name: "Grok 4.6",
        description: "Latest Grok model",
      },
    ],
  },
] satisfies ModelCategory[];

describe("ModelReasoningSelector", () => {
  it("combines the selected model and effort in one trigger", () => {
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
      />
    );

    const trigger = screen.getByRole("button", { name: /model and effort/i });
    expect(trigger).toHaveTextContent("claude sonnet 4.6High");
    expect(trigger.querySelectorAll("svg")).toHaveLength(1);
  });

  it("prefixes the trigger with the agent and switches it through an Agent submenu", async () => {
    const onHarnessChange = vi.fn();
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        harness="claude"
        onHarnessChange={onHarnessChange}
      />
    );

    const trigger = screen.getByRole("button", {
      name: "Agent, model and effort: Claude Agent, claude sonnet 4.6, High",
    });
    expect(trigger).toHaveTextContent("Claude Agent:claude sonnet 4.6High");
    expect(trigger.querySelector("svg title")).toHaveTextContent("Anthropic");

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const agentMenu = await screen.findByRole("menuitem", { name: /^agent/i });
    expect(agentMenu).toHaveTextContent("Claude Agent");
    agentMenu.focus();
    fireEvent.keyDown(agentMenu, { key: "ArrowRight" });
    const openCode = await screen.findByRole("menuitemradio", { name: "OpenCode" });
    expect(openCode.querySelector("svg title")).toHaveTextContent("OpenCode");
    fireEvent.click(openCode);
    expect(onHarnessChange).toHaveBeenCalledWith("opencode");
  });

  it("keeps the agent prefix but offers no Agent row once the harness is fixed", async () => {
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        harness="opencode"
      />
    );

    const trigger = screen.getByRole("button", { name: /^Agent, model and effort: OpenCode,/ });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    await screen.findByRole("menuitem", { name: /model/i });
    expect(screen.queryByRole("menuitem", { name: /^agent/i })).not.toBeInTheDocument();
  });

  it("drills into agent options on mobile", async () => {
    mocks.isMobile = true;
    const onHarnessChange = vi.fn();
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        harness="claude"
        onHarnessChange={onHarnessChange}
      />
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: /model and effort/i }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: /^agent/i }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "OpenCode" }));
    expect(onHarnessChange).toHaveBeenCalledWith("opencode");
  });

  it("selects model and effort through nested menus", async () => {
    const onModelChange = vi.fn();
    const onReasoningEffortChange = vi.fn();
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={onModelChange}
        onReasoningEffortChange={onReasoningEffortChange}
      />
    );

    const trigger = screen.getByRole("button", { name: /model and effort/i });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const modelMenu = await screen.findByRole("menuitem", { name: /model/i });
    modelMenu.focus();
    fireEvent.keyDown(modelMenu, { key: "ArrowRight" });
    const grokOption = await screen.findByRole("menuitemradio", { name: /grok 4.6/i });
    expect(grokOption.closest('[role="menu"]')).toHaveClass("max-h-56", "overflow-y-auto");
    expect(grokOption.closest('[role="menu"]')).toHaveAttribute("data-align", "end");
    fireEvent.click(grokOption);
    expect(onModelChange).toHaveBeenCalledWith("xai/grok-4.6");

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const effortMenu = await screen.findByRole("menuitem", { name: /effort/i });
    effortMenu.focus();
    fireEvent.keyDown(effortMenu, { key: "ArrowRight" });
    const maxEffort = await screen.findByRole("menuitemradio", { name: "Max" });
    expect(maxEffort.closest('[role="menu"]')).toHaveAttribute("data-align", "end");
    fireEvent.click(maxEffort);
    expect(onReasoningEffortChange).toHaveBeenCalledWith("max");
  });

  it("shows the default effort when switching back from Grok", async () => {
    const { rerender } = render(
      <ModelReasoningSelector
        selectedModel="xai/grok-4.6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
      />
    );

    rerender(
      <ModelReasoningSelector
        selectedModel="openai/gpt-5.6-sol"
        reasoningEffort={undefined}
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
      />
    );

    const trigger = screen.getByRole("button", { name: /model and effort/i });
    expect(trigger).toHaveTextContent("gpt 5.6 solMedium");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const effortMenu = await screen.findByRole("menuitem", { name: /effort.*medium/i });
    effortMenu.focus();
    fireEvent.keyDown(effortMenu, { key: "ArrowRight" });
    expect(await screen.findByRole("menuitemradio", { name: "Default" })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });

  it("allows returning to the default effort", async () => {
    const onReasoningEffortChange = vi.fn();
    const { rerender } = render(
      <ModelReasoningSelector
        selectedModel="openai/gpt-5.5"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
      />
    );

    const trigger = screen.getByRole("button", { name: /model and effort/i });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const effortMenu = await screen.findByRole("menuitem", { name: /effort/i });
    effortMenu.focus();
    fireEvent.keyDown(effortMenu, { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Default" }));
    expect(onReasoningEffortChange).toHaveBeenCalledWith(undefined);

    rerender(
      <ModelReasoningSelector
        selectedModel="openai/gpt-5.5"
        reasoningEffort={undefined}
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={onReasoningEffortChange}
      />
    );
    expect(screen.getByRole("button", { name: /model and effort/i })).toHaveTextContent(
      "gpt 5.5Default"
    );
  });

  it("drills into model options without a clipped side menu on mobile", async () => {
    mocks.isMobile = true;
    render(
      <ModelReasoningSelector
        selectedModel="anthropic/claude-sonnet-4-6"
        reasoningEffort="high"
        items={items}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
      />
    );

    const trigger = screen.getByRole("button", { name: /model and effort/i });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: /model/i }));

    expect(await screen.findByRole("menuitem", { name: "Back" })).toBeInTheDocument();
    expect(screen.getByRole("menu").style.maxHeight).toBe(
      "min(14rem, var(--radix-dropdown-menu-content-available-height))"
    );
    expect(screen.getByRole("menuitemradio", { name: /claude sonnet 4.6/i })).toHaveAttribute(
      "aria-checked",
      "true"
    );
  });
});

it("offers Codex in the mobile agent picker", async () => {
  mocks.isMobile = true;

  const change = vi.fn();
  render(
    <ModelReasoningSelector
      selectedModel="openai/gpt-5.6-sol"
      reasoningEffort="max"
      items={items}
      onModelChange={vi.fn()}
      onReasoningEffortChange={vi.fn()}
      harness="codex"
      onHarnessChange={change}
    />
  );
  fireEvent.pointerDown(screen.getByRole("button", { name: /agent, model and effort/i }), {
    button: 0,
    ctrlKey: false,
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: /^agent/i }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Codex" }));
  expect(change).toHaveBeenCalledWith("codex");
});

describe("ModelReasoningSelector for Amazon Bedrock", () => {
  it.each([
    ["amazon-bedrock/amazon.nova-pro-v1:0", "Amazon Nova Pro"],
    ["amazon-bedrock/amazon.nova-micro-v1:0", "Amazon Nova Micro"],
  ] as const)("offers no effort picker for %s, which has no reasoning efforts", (model, name) => {
    render(
      <ModelReasoningSelector
        selectedModel={model}
        reasoningEffort={undefined}
        items={[{ category: "Amazon Bedrock", models: [{ id: model, name, description: "" }] }]}
        onModelChange={vi.fn()}
        onReasoningEffortChange={vi.fn()}
        harness="opencode"
      />
    );

    expect(screen.getByRole("button", { name: /Nova (Pro|Micro)|nova (pro|micro)/i })).toBeTruthy();
    fireEvent.pointerDown(screen.getByRole("button"), { button: 0, ctrlKey: false });
    expect(screen.queryByRole("menuitem", { name: /Effort/ })).toBeNull();
  });

  it("offers Ergo's efforts without none and Nova 2 Lite's with it", async () => {
    const efforts = async (model: ValidModel) => {
      cleanup();
      render(
        <ModelReasoningSelector
          selectedModel={model}
          reasoningEffort={undefined}
          items={[
            { category: "Amazon Bedrock", models: [{ id: model, name: "M", description: "" }] },
          ]}
          onModelChange={vi.fn()}
          onReasoningEffortChange={vi.fn()}
          harness="opencode"
        />
      );
      fireEvent.pointerDown(screen.getByRole("button"), { button: 0, ctrlKey: false });
      const trigger = await screen.findByRole("menuitem", { name: /Effort/ });
      trigger.focus();
      fireEvent.keyDown(trigger, { key: "ArrowRight" });
      return (await screen.findAllByRole("menuitemradio")).map((item) => item.textContent);
    };
    expect(await efforts("amazon-bedrock/global.amazon.ergo-1.0")).not.toContain("None");
    expect(await efforts("amazon-bedrock/global.amazon.nova-2-lite-v1:0")).toContain("None");
  });
});
