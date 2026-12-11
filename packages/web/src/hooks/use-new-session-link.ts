"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import type { ModelCategory, ValidModel } from "@open-inspect/shared/models";
import { MAX_TARGET_REPOSITORIES } from "@open-inspect/shared/types/repositories";
import type { Repo } from "@/hooks/use-repos";
import { repositorySelectionKey } from "@/lib/repository-selection";
import {
  parseNewSessionLinkQuery,
  resolveNewSessionLinkRepository,
  withoutNewSessionLinkParams,
  type NewSessionLink,
} from "@/lib/new-session-link";

export interface NewSessionLinkTargets {
  /** True once the stored prompt draft has been adopted into `prompt`. */
  promptReady: boolean;
  /** The composer's current prompt, used to offer restoring a draft the link replaces. */
  prompt: string;
  setPrompt: (prompt: string) => void;
  repos: Repo[];
  reposLoading: boolean;
  selectRepository: (repoFullName: string) => void;
  selectRepositories: (repoFullNames: string[]) => void;
  /** Harnesses a connected credential can serve; undefined while unknown. */
  availableHarnesses: readonly HarnessId[] | undefined;
  harness: HarnessId;
  selectHarness: (harness: HarnessId) => void;
  modelsLoading: boolean;
  /** The models the current harness can run. */
  modelOptions: readonly ModelCategory[];
  selectModel: (model: ValidModel) => void;
}

/**
 * Applies a web intent (see lib/new-session-link) to the home composer. Each value is applied
 * once, when the composer can take it: the prompt once the prompt draft is ready, repositories
 * once they appear in the repository list, the harness once credentials are known, and the
 * model once the linked harness is selected and models have loaded. The parameters are removed
 * from the address bar so a reload keeps the person's edits.
 *
 * An unsent draft that the link replaces can be restored from the toast. Linked repositories are
 * selected together or not at all: while any is missing from the list they all stay pending, so they are selected if the list later includes them (after a
 * failed fetch, or when the composer switches to a team that can use them), until the person
 * picks a target themselves (`cancelPendingRepository`).
 */
export function useNewSessionLink({
  promptReady,
  prompt,
  setPrompt,
  repos,
  reposLoading,
  selectRepository,
  selectRepositories,
  availableHarnesses,
  harness,
  selectHarness,
  modelsLoading,
  modelOptions,
  selectModel,
}: NewSessionLinkTargets) {
  const [link, setLink] = useState<NewSessionLink | null>(null);
  const promptApplied = useRef(false);
  const repositoryApplied = useRef(false);
  const missingRepositoryReported = useRef(false);
  const [harnessSettled, setHarnessSettled] = useState(false);
  const modelApplied = useRef(false);
  const currentPrompt = useRef(prompt);
  currentPrompt.current = prompt;

  // The address bar, read once on mount: the home page is not wrapped in a Suspense boundary
  // for useSearchParams, and the link only needs reading when the composer opens.
  useEffect(() => {
    const parsed = parseNewSessionLinkQuery(window.location.search);
    if (!parsed) return;
    setLink(parsed);
    const { pathname, search, hash } = window.location;
    window.history.replaceState(
      window.history.state,
      "",
      `${pathname}${withoutNewSessionLinkParams(search)}${hash}`
    );
    if (parsed.unknown.length > 0) {
      toast.error(`This link has a ${parsed.unknown.join(" and ")} this workspace does not know.`);
    }
  }, []);

  useEffect(() => {
    if (!link?.prompt || !promptReady || promptApplied.current) return;
    promptApplied.current = true;
    const previous = currentPrompt.current;
    setPrompt(link.prompt);
    if (previous.trim() && previous !== link.prompt) {
      toast("Replaced your unsent draft", {
        action: { label: "Restore", onClick: () => setPrompt(previous) },
      });
    }
  }, [link, promptReady, setPrompt]);

  useEffect(() => {
    if (!link || link.repositories.length === 0) return;
    if (reposLoading || repositoryApplied.current) return;
    // An empty list is a failed or not-yet-useful load; the picker reports that itself.
    if (repos.length === 0) return;
    const resolved = link.repositories.map((name) => ({
      name,
      repo: resolveNewSessionLinkRepository(name, repos),
    }));
    const missing = resolved.filter(({ repo }) => !repo).map(({ name }) => name);
    if (missing.length > 0) {
      if (!missingRepositoryReported.current) {
        missingRepositoryReported.current = true;
        const noun = missing.length === 1 ? "Repository" : "Repositories";
        const verb = missing.length === 1 ? "is" : "are";
        toast.error(`${noun} ${missing.join(", ")} ${verb} not available here.`);
      }
      return;
    }

    repositoryApplied.current = true;
    // Different spellings (`web`, `acme/web`) can name the same repository.
    const matched = [...new Map(resolved.map(({ repo }) => [repo!.fullName, repo!])).values()];
    if (matched.length === 1) {
      selectRepository(matched[0].fullName);
      return;
    }
    // The same checks the repository picker applies, so the link never selects a target that
    // cannot launch.
    if (matched.length > MAX_TARGET_REPOSITORIES) {
      toast.error(
        `This link names ${matched.length} repositories; a session can use up to ${MAX_TARGET_REPOSITORIES}.`
      );
      return;
    }
    const checkoutNames = new Set(matched.map((repo) => repo.name.toLowerCase()));
    if (checkoutNames.size < matched.length) {
      toast.error("This link names repositories with the same name, which one session cannot use.");
      return;
    }
    selectRepositories(matched.map((repo) => repositorySelectionKey(repo.owner, repo.name)));
  }, [link, repos, reposLoading, selectRepository, selectRepositories]);

  useEffect(() => {
    if (!link || harnessSettled) return;
    if (!link.harness) {
      setHarnessSettled(true);
      return;
    }
    if (!availableHarnesses) return;
    setHarnessSettled(true);
    if (availableHarnesses.includes(link.harness)) selectHarness(link.harness);
    else toast.error(`The ${link.harness} agent has no connected credential here.`);
  }, [link, harnessSettled, availableHarnesses, selectHarness]);

  useEffect(() => {
    if (!link?.model || !harnessSettled || modelsLoading || modelApplied.current) return;
    // The model list depends on the effective harness, which is final once credentials are known.
    if (!availableHarnesses) return;
    if (link.harness && !availableHarnesses.includes(link.harness)) {
      // The model was chosen for a harness the person cannot use; the harness notice covers it.
      modelApplied.current = true;
      return;
    }
    if (link.harness && harness !== link.harness) return;
    modelApplied.current = true;
    const available = modelOptions.some((group) =>
      group.models.some((model) => model.id === link.model)
    );
    if (available) selectModel(link.model);
    else toast.error(`The model ${link.model} is not available for this agent.`);
  }, [link, harnessSettled, modelsLoading, availableHarnesses, harness, modelOptions, selectModel]);

  const cancelPendingRepository = useCallback(() => {
    repositoryApplied.current = true;
  }, []);

  return { cancelPendingRepository };
}
