/**
 * The Slack classification prompt. It is bounded whatever the catalog size: the
 * message and thread context each get a small slice, and the targets listed are the
 * ones most relevant to them, so the classify route never sees an oversized prompt.
 */

import type { Environment } from "@open-inspect/shared/types/environments";
import type { RepoConfig } from "@open-inspect/shared/types/repository-catalog";
import {
  CLASSIFICATION_CONTEXT_BUDGET_CHARS,
  CLASSIFICATION_MAX_CANDIDATES,
  CLASSIFICATION_PROMPT_BUDGET_CHARS,
  selectRelevantCandidates,
} from "@open-inspect/shared/classification";
import type { ThreadContext } from "../types";
import { NO_REPOSITORY_TARGET_VALUE } from "../targets";
import type { TargetCatalog } from "./catalog";
import { buildRepoDescriptions } from "./repos";
import { buildEnvironmentDescriptions } from "./environments";
import { createLogger } from "../logger";

const log = createLogger("classifier-prompt");

/** Room for the environments heading, which renders only when environments exist. */
const SECTION_HEADER_ALLOWANCE = 512;

/** Room for the prompt's instructions and the note that the list is a subset. */
const TEMPLATE_ALLOWANCE = 4096;

const TRUNCATION_MARKER = " …[truncated]";

/** Cut `text` to at most `maxChars`, marking the cut. */
function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRUNCATION_MARKER.length) return text.slice(0, Math.max(0, maxChars));
  return text.slice(0, maxChars - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/** One target per line: the ID whole, then its details cut to fit `maxChars`. */
function compactLine(
  id: string,
  details: Array<string | null | undefined>,
  maxChars: number
): string {
  const head = `- **${id}**`;
  const text = details.filter(Boolean).join("; ");
  return text ? head + truncate(`: ${text}`, Math.max(0, maxChars - head.length)) : head;
}

interface TargetSections {
  repos: string;
  environments: string;
}

/** A catalog cut to its most relevant targets, with the note that says so. */
type PromptCatalog = TargetCatalog & { subsetNote?: string };

/** Put the subset note, if any, ahead of the repository list. */
function withNote(catalog: PromptCatalog, sections: TargetSections): TargetSections {
  return catalog.subsetNote
    ? { ...sections, repos: `${catalog.subsetNote}\n${sections.repos}` }
    : sections;
}

function fullSections(catalog: PromptCatalog): TargetSections {
  return withNote(catalog, {
    repos: buildRepoDescriptions(catalog.repos),
    environments: buildEnvironmentDescriptions(catalog.environments),
  });
}

function idOnlySections(catalog: PromptCatalog): TargetSections {
  return withNote(catalog, {
    repos:
      catalog.repos.length > 0
        ? catalog.repos.map((repo) => `- **${repo.id}**`).join("\n")
        : buildRepoDescriptions([]),
    environments: catalog.environments.map((env) => `- **${env.id}**`).join("\n"),
  });
}

/** Every target ID whole, with the room left shared evenly among their details. */
function compactSections(catalog: PromptCatalog, maxChars: number): TargetSections {
  const count = catalog.repos.length + catalog.environments.length;
  const perTarget = Math.floor((maxChars - count) / Math.max(1, count));
  return withNote(catalog, {
    repos:
      catalog.repos.length > 0
        ? catalog.repos
            .map((repo: RepoConfig) =>
              compactLine(
                repo.id,
                [
                  repo.description,
                  repo.aliases?.length ? `also known as ${repo.aliases.join(", ")}` : undefined,
                  repo.keywords?.length ? `keywords ${repo.keywords.join(", ")}` : undefined,
                ],
                perTarget
              )
            )
            .join("\n")
        : buildRepoDescriptions([]),
    environments: catalog.environments
      .map((env: Environment) =>
        compactLine(
          env.id,
          [
            `"${env.name}"`,
            env.description,
            `repositories ${env.repositories.map((r) => `${r.repoOwner}/${r.repoName}`).join(", ")}`,
          ],
          perTarget
        )
      )
      .join("\n"),
  });
}

function renderContext(context: ThreadContext | undefined): string {
  if (!context) return "";
  return `
## Context

**Channel**: ${context.channelName ? `#${context.channelName}` : context.channelId}
${context.channelDescription ? `**Channel Description**: ${context.channelDescription}` : ""}
${context.threadTs ? `**In Thread**: Yes` : "**In Thread**: No"}
${
  context.previousMessages?.length
    ? `**Previous Messages in Thread**:
${context.previousMessages.map((m) => `- ${m}`).join("\n")}`
    : ""
}`;
}

function render(message: string, sections: TargetSections, contextSection: string): string {
  const environmentSection = sections.environments
    ? `
## Available Environments

Environments are saved multi-repository workspaces. Prefer an environment over a
single repository when the message names it, or when the work spans several of
its repositories.
${sections.environments}
`
    : "";

  return `You are a target classifier for a coding agent. Your job is to determine which repository, environment, or repository-less sandbox a Slack message needs.

## Available Repositories
${sections.repos}
${environmentSection}

## No Repository Target

Use targetId "${NO_REPOSITORY_TARGET_VALUE}" when the task should run in an empty sandbox without cloning a repository.
Choose this target when the task does not require any available repository or environment. Include likely repository targets as alternatives when applicable.
${contextSection}

## User's Message
${message}

## Your Task

Analyze the message and context to determine which target the user needs.

Consider:
1. Explicit mentions of repository or environment names or aliases
2. Technical keywords that match repository technologies
3. File paths or code patterns mentioned
4. Channel associations (some channels are associated with specific repos)
5. Context from previous messages in the thread
6. Whether the task requires any repository at all

## Response Format

Respond with a JSON object with these fields:
- targetId: a repository "owner/name", an environment id ("env_…"), "${NO_REPOSITORY_TARGET_VALUE}", or null if unclear
- confidence: "high" | "medium" | "low"
- reasoning: brief explanation
- alternatives: other reasonable targets, especially whenever clarification may be required`;
}

/**
 * The thread context cut to its slice: the oldest messages go first, then the
 * channel description.
 */
function fitContext(context: ThreadContext | undefined): ThreadContext | undefined {
  if (!context) return undefined;
  const previous = [...(context.previousMessages ?? [])];
  let ctx: ThreadContext = { ...context, previousMessages: previous };
  const fits = () => renderContext(ctx).length <= CLASSIFICATION_CONTEXT_BUDGET_CHARS;
  while (previous.length > 1 && !fits()) previous.shift();
  if (previous.length === 1 && !fits()) {
    previous[0] = truncate(previous[0], CLASSIFICATION_CONTEXT_BUDGET_CHARS / 2);
  }
  if (!fits()) ctx = { ...ctx, channelDescription: undefined };
  return ctx;
}

/**
 * The targets most relevant to the request, at most CLASSIFICATION_MAX_CANDIDATES
 * and within the room the request leaves for their IDs. A catalog that is already
 * short enough comes back whole.
 */
function relevantCatalog(
  catalog: TargetCatalog,
  request: string,
  idsMaxChars: number
): PromptCatalog {
  type Candidate = { repo: RepoConfig } | { environment: Environment };
  const candidates: Candidate[] = [
    ...catalog.repos.map((repo) => ({ repo })),
    ...catalog.environments.map((environment) => ({ environment })),
  ];
  const idOf = (c: Candidate) => ("repo" in c ? c.repo.id : c.environment.id);
  const { selected, total } = selectRelevantCandidates(
    candidates,
    request,
    (c) =>
      "repo" in c
        ? [c.repo.id, c.repo.description, ...(c.repo.aliases ?? []), ...(c.repo.keywords ?? [])]
            .filter(Boolean)
            .join(" ")
        : [
            c.environment.id,
            c.environment.name,
            c.environment.description,
            ...c.environment.repositories.map((r) => `${r.repoOwner} ${r.repoName}`),
          ].join(" "),
    (c) => `- **${idOf(c)}**`.length,
    { maxCount: CLASSIFICATION_MAX_CANDIDATES, maxChars: idsMaxChars }
  );
  if (selected.length === total) return catalog;

  log.info("classifier.catalog_truncated", { targets_kept: selected.length, targets_total: total });
  return {
    repos: selected.flatMap((c) => ("repo" in c ? [c.repo] : [])),
    environments: selected.flatMap((c) => ("environment" in c ? [c.environment] : [])),
    subsetNote: `(This list is a subset: the ${selected.length} targets most relevant to the message, out of ${total}. If none fits, use null or "${NO_REPOSITORY_TARGET_VALUE}".)`,
  };
}

/**
 * Build the classification prompt, bounded by CLASSIFICATION_PROMPT_BUDGET_CHARS.
 * The message and the thread context are cut to their own slices, the catalog is
 * cut to the targets most relevant to them (all of it when it is short), and the
 * listed targets get their details when those fit, shortened evenly when they do
 * not, and are bare IDs as a last resort.
 */
export function buildClassificationPrompt(
  message: string,
  fullCatalog: TargetCatalog,
  context?: ThreadContext
): string {
  const msg = truncate(message, CLASSIFICATION_CONTEXT_BUDGET_CHARS);
  const ctx = fitContext(context);
  const contextSection = renderContext(ctx);
  const catalog = relevantCatalog(
    fullCatalog,
    [msg, ctx?.channelName, ctx?.channelDescription, ...(ctx?.previousMessages ?? [])]
      .filter(Boolean)
      .join(" "),
    CLASSIFICATION_PROMPT_BUDGET_CHARS -
      2 * CLASSIFICATION_CONTEXT_BUDGET_CHARS -
      TEMPLATE_ALLOWANCE
  );

  const emptySections = { repos: "", environments: "" };
  const emptyLength = render(msg, emptySections, contextSection).length;
  const budget = CLASSIFICATION_PROMPT_BUDGET_CHARS - emptyLength;
  const sectionsLength = (s: TargetSections) => render(msg, s, contextSection).length - emptyLength;
  for (const sections of [
    fullSections(catalog),
    compactSections(catalog, budget - SECTION_HEADER_ALLOWANCE),
  ]) {
    if (sectionsLength(sections) <= budget) return render(msg, sections, contextSection);
  }
  return render(msg, idOnlySections(catalog), contextSection);
}
