import { describe, expect, it } from "vitest";
import {
  CLASSIFICATION_CONTEXT_BUDGET_CHARS,
  CLASSIFICATION_MAX_CANDIDATES,
  CLASSIFICATION_PROMPT_BUDGET_CHARS,
  MAX_CLASSIFICATION_PROMPT_CHARS,
} from "@open-inspect/shared/classification";
import type { Environment } from "@open-inspect/shared/types/environments";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import { buildClassificationPrompt } from "./prompt";
import type { ThreadContext } from "../types";

function repo(i: number, description = "d".repeat(410)): RepoConfig {
  const name = `repo-${i}`;
  return {
    id: `acme/${name}`,
    owner: "acme",
    name,
    fullName: `acme/${name}`,
    displayName: name,
    description,
    defaultBranch: "main",
    private: false,
    aliases: [`alias-${i}`],
  };
}

function environment(i: number, description = "e".repeat(410)): Environment {
  return {
    id: `env_${i}`,
    name: `Env ${i}`,
    description,
    repositories: [{ repoOwner: "acme", repoName: `repo-${i}` }],
  } as unknown as Environment;
}

const context: ThreadContext = {
  channelId: "C1",
  channelName: "eng",
  channelDescription: "Engineering",
  threadTs: "1.0",
  previousMessages: ["first message", "second message"],
};

describe("buildClassificationPrompt", () => {
  it("keeps full target details when the prompt fits", () => {
    const prompt = buildClassificationPrompt(
      "Fix the login bug",
      { repos: [repo(1, "Alpha service")], environments: [environment(1, "Full stack")] },
      context
    );

    expect(prompt).toContain("  - Description: Alpha service");
    expect(prompt).toContain("  - Default branch: main");
    expect(prompt).toContain("## Available Environments");
    expect(prompt).toContain("  - Description: Full stack");
    expect(prompt).toContain("- second message");
    expect(prompt).not.toContain("[truncated]");
  });

  it("lists every target of a short catalog without calling it a subset", () => {
    const repos = Array.from({ length: 5 }, (_, i) => repo(i));
    const prompt = buildClassificationPrompt("Fix the login bug", { repos, environments: [] });

    for (const r of repos) expect(prompt).toContain(`- **${r.id}**`);
    expect(prompt).not.toContain("is a subset");
  });

  it("bounds a large catalog to the relevant targets and says it is a subset", () => {
    const ledger = { ...repo(999, "Ledger rounding"), id: "acme/billing-ledger" };
    const repos = [...Array.from({ length: 450 }, (_, i) => repo(i)), ledger];
    const environments = Array.from({ length: 50 }, (_, i) => environment(i));
    const message = "Fix the billing ledger rounding";
    const prompt = buildClassificationPrompt(message, { repos, environments }, context);

    expect(prompt.length).toBeLessThanOrEqual(CLASSIFICATION_PROMPT_BUDGET_CHARS);
    expect(prompt.length).toBeLessThan(MAX_CLASSIFICATION_PROMPT_CHARS);
    expect(prompt).toContain("- **acme/billing-ledger**");
    expect(prompt).toContain(`out of 501`);
    expect(prompt).toContain("is a subset");
    expect(prompt.match(/^- \*\*(acme\/|env_)/gm)?.length).toBeLessThanOrEqual(
      CLASSIFICATION_MAX_CANDIDATES
    );
    expect(prompt).toContain(`## User's Message\n${message}\n`);
    expect(prompt).toContain("Respond with a JSON object");
  });

  it("keeps the catalog's order among equally relevant targets", () => {
    const repos = Array.from({ length: 120 }, (_, i) => repo(i));
    const prompt = buildClassificationPrompt("Zebra", { repos, environments: [] });

    expect(prompt).toContain("- **acme/repo-0**");
    expect(prompt).toContain(`- **acme/repo-${CLASSIFICATION_MAX_CANDIDATES - 1}**`);
    expect(prompt).not.toContain(`- **acme/repo-${CLASSIFICATION_MAX_CANDIDATES}**`);
  });

  it("drops the oldest thread messages to fit the context slice", () => {
    const big = "m".repeat(CLASSIFICATION_CONTEXT_BUDGET_CHARS / 2);
    const prompt = buildClassificationPrompt(
      "Fix the login bug",
      { repos: [repo(1), repo(2)], environments: [] },
      { ...context, previousMessages: [`old ${big}`, `new ${big}`, "latest"] }
    );

    expect(prompt).not.toContain("- old ");
    expect(prompt).toContain("- latest");
    expect(prompt).toContain("## User's Message\nFix the login bug\n");
  });

  it("cuts an oversized message to its slice and keeps the prompt bounded", () => {
    const repos = Array.from({ length: 20 }, (_, i) => repo(i));
    const prompt = buildClassificationPrompt(
      "x".repeat(MAX_CLASSIFICATION_PROMPT_CHARS),
      { repos, environments: [environment(1)] },
      context
    );

    expect(prompt.length).toBeLessThanOrEqual(CLASSIFICATION_PROMPT_BUDGET_CHARS);
    expect(prompt).toContain("[truncated]");
    for (const r of repos) expect(prompt).toContain(`- **${r.id}**`);
    expect(prompt).toContain("- **env_1**");
  });
});
