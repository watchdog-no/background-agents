import { isValidHarness, type HarnessId } from "@open-inspect/shared/harnesses";
import { isValidModel, normalizeModelId, type ValidModel } from "@open-inspect/shared/models";
import { MAX_WEB_PROMPT_CHARS } from "@open-inspect/shared/types/websocket";

/**
 * Web intents: links that open the new-session form filled in, such as a starter task an agent
 * suggests or a link in a runbook. Opening one never starts a session: the person reviews the
 * form and presses Send.
 *
 * Format: `/?prompt=<text>&repository=<owner>/<name>&harness=<id>&model=<id>&source=<label>`.
 * Every parameter is optional, and `repository` may repeat to select several repositories. A
 * repository may be a bare name when only one repository has it.
 */
export const NEW_SESSION_LINK_PATH = "/";

const PROMPT_PARAM = "prompt";
const REPOSITORY_PARAM = "repository";
const HARNESS_PARAM = "harness";
const MODEL_PARAM = "model";
const SOURCE_PARAM = "source";
const NEW_SESSION_LINK_PARAMS = [
  PROMPT_PARAM,
  REPOSITORY_PARAM,
  HARNESS_PARAM,
  MODEL_PARAM,
  SOURCE_PARAM,
] as const;

export interface NewSessionLink {
  prompt: string | null;
  /** Distinct repositories, in link order. */
  repositories: string[];
  harness: HarnessId | null;
  model: ValidModel | null;
  /** Free-form label for where the link came from; it is only kept in the URL. */
  source: string | null;
  /** Parameters whose values this deployment does not know, such as `harness=foo`. */
  unknown: string[];
}

export interface NewSessionLinkInput {
  prompt?: string;
  repositories?: readonly string[];
  harness?: HarnessId;
  model?: ValidModel;
  source?: string;
}

export function buildNewSessionLink({
  prompt,
  repositories = [],
  harness,
  model,
  source,
}: NewSessionLinkInput): string {
  const query = new URLSearchParams();
  for (const repository of repositories) query.append(REPOSITORY_PARAM, repository);
  if (harness) query.set(HARNESS_PARAM, harness);
  if (model) query.set(MODEL_PARAM, model);
  if (source) query.set(SOURCE_PARAM, source);
  if (prompt) query.set(PROMPT_PARAM, prompt);
  const queryString = query.toString();
  return queryString ? `${NEW_SESSION_LINK_PATH}?${queryString}` : NEW_SESSION_LINK_PATH;
}

function nonEmpty(value: string | null): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** The prompt cut to the composer's limit, without leaving half of a surrogate pair. */
function capPrompt(prompt: string): string {
  if (prompt.length <= MAX_WEB_PROMPT_CHARS) return prompt;
  const capped = prompt.slice(0, MAX_WEB_PROMPT_CHARS);
  const last = capped.charCodeAt(capped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? capped.slice(0, -1) : capped;
}

function distinctRepositories(values: string[]): string[] {
  const seen = new Set<string>();
  const repositories: string[] = [];
  for (const value of values) {
    const repository = nonEmpty(value);
    if (!repository || seen.has(repository.toLowerCase())) continue;
    seen.add(repository.toLowerCase());
    repositories.push(repository);
  }
  return repositories;
}

/** The new-session form values in a query string, or null when it carries none. */
export function parseNewSessionLinkQuery(search: string): NewSessionLink | null {
  const query = new URLSearchParams(search);
  const rawPrompt = nonEmpty(query.get(PROMPT_PARAM));
  const repositories = distinctRepositories(query.getAll(REPOSITORY_PARAM));
  const rawHarness = nonEmpty(query.get(HARNESS_PARAM));
  const rawModel = nonEmpty(query.get(MODEL_PARAM));
  if (!rawPrompt && repositories.length === 0 && !rawHarness && !rawModel) return null;

  const unknown: string[] = [];
  const harness = rawHarness && isValidHarness(rawHarness) ? rawHarness : null;
  if (rawHarness && !harness) unknown.push(HARNESS_PARAM);
  const model =
    rawModel && isValidModel(rawModel) ? (normalizeModelId(rawModel) as ValidModel) : null;
  if (rawModel && !model) unknown.push(MODEL_PARAM);

  return {
    prompt: rawPrompt ? capPrompt(rawPrompt) : null,
    repositories,
    harness,
    model,
    source: nonEmpty(query.get(SOURCE_PARAM)),
    unknown,
  };
}

/**
 * The in-app href for a markdown link that is a web intent, or null. Only the home path with
 * form values qualifies, so agent text cannot turn other relative links into in-app navigation.
 */
export function newSessionLinkHref(href: string | undefined): string | null {
  if (!href || !href.startsWith(`${NEW_SESSION_LINK_PATH}?`)) return null;
  // Only the query counts: the hook reads `location.search`, which excludes the fragment.
  const fragmentStart = href.indexOf("#");
  const search = href.slice(
    NEW_SESSION_LINK_PATH.length,
    fragmentStart === -1 ? undefined : fragmentStart
  );
  return parseNewSessionLinkQuery(search) ? href : null;
}

/** The query string with the web intent parameters removed, for clearing them once read. */
export function withoutNewSessionLinkParams(search: string): string {
  const query = new URLSearchParams(search);
  for (const param of NEW_SESSION_LINK_PARAMS) query.delete(param);
  const queryString = query.toString();
  return queryString ? `?${queryString}` : "";
}

/**
 * The repository a link names, matched against the repositories the person can use: a full
 * `owner/name` (case-insensitive), or a bare name that only one repository has.
 */
export function resolveNewSessionLinkRepository<T extends { fullName: string; name: string }>(
  repository: string,
  repos: readonly T[]
): T | null {
  const wanted = repository.toLowerCase();
  const byFullName = repos.find((repo) => repo.fullName.toLowerCase() === wanted);
  if (byFullName) return byFullName;
  if (wanted.includes("/")) return null;
  const byName = repos.filter((repo) => repo.name.toLowerCase() === wanted);
  return byName.length === 1 ? byName[0] : null;
}
