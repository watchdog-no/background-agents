/**
 * Domain terms for image builds.
 *
 * An image build bakes a provider-opaque prebuilt artifact for a *scope* — an
 * environment (an ordered repository set) or, once the repo scope lands, a
 * single repository. The artifact is provider-opaque (Modal image id, Vercel
 * snapshot id, E2B template id); code outside provider adapters
 * treats those ids as opaque. Drift is tracked per repository
 * (`repository_shas`) and spawn selection is gated by the runtime version
 * baked at build time.
 */
import {
  formatRepositoryFullName,
  parseRepositoryFullName,
} from "@open-inspect/shared/types/repositories";
import {
  IMAGE_BUILD_PROVIDER_IDS,
  type ImageBuildScopeKind,
  type ImageBuildStatus,
} from "@open-inspect/shared/types/image-builds";
import type { HarnessId } from "@open-inspect/shared/harnesses";
import { getModelProvider } from "@open-inspect/shared/model-providers";
import { z } from "zod";
import {
  HARNESS_MIN_RUNTIME_GENERATION,
  MIN_COMPATIBLE_RUNTIME_GENERATION,
  PROVIDER_MIN_RUNTIME_GENERATION,
} from "../sandbox/runtime-manifest";

export { IMAGE_BUILD_PROVIDER_IDS } from "@open-inspect/shared/types/image-builds";

export const imageBuildProviderSchema = z.enum(IMAGE_BUILD_PROVIDER_IDS);

export type ImageBuildProvider = z.infer<typeof imageBuildProviderSchema>;

/**
 * What an image bakes. `id` is a lowercase `owner/name` pair for repo scopes
 * (construct via repoImageBuildScope so the normalization has one home) and
 * an environment id for environment scopes. Everything downstream of scope
 * resolution (scope.ts) is scope-agnostic.
 */
export interface ImageBuildScope {
  kind: ImageBuildScopeKind;
  id: string;
}

/** The repo scope for a repository, id normalized to lowercase `owner/name`. */
export function repoImageBuildScope(repoOwner: string, repoName: string): ImageBuildScope {
  return {
    kind: "repo",
    id: formatRepositoryFullName({ repoOwner, repoName }).toLowerCase(),
  };
}

/**
 * Split a repo scope id back into its structured identity. Null on malformed
 * values — callers fail closed (a malformed id can only come from a raw store
 * write, never from repoImageBuildScope).
 */
export function parseRepoScopeId(scopeId: string): { repoOwner: string; repoName: string } | null {
  return parseRepositoryFullName(scopeId);
}

/** Opaque provider artifact reference, optionally tied to the build sandbox that produced it. */
export interface ImageBuildProviderImageRef {
  providerImageId: string;
  providerSessionId?: string | null;
}

export interface SupersededImageBuild {
  imageBuildId: string;
  image: ImageBuildProviderImageRef;
}

export type MarkImageBuildReadyResult =
  | { type: "marked_ready"; supersededImages: SupersededImageBuild[] }
  | { type: "superseded_by_newer_ready"; supersededImage: SupersededImageBuild }
  | { type: "not_accepting_completion" };

/** Minimal build row shape needed before accepting a callback. */
export interface ImageBuildCallbackBuild {
  id: string;
  scope: ImageBuildScope;
  provider: ImageBuildProvider;
  status: ImageBuildStatus;
}

/**
 * Compatibility floor for prebuilt images and session snapshot execution.
 *
 * Bumped ONLY on breaking runtime changes, never on routine CACHE_BUSTER
 * bumps. Snapshot incompatibility holds startup; it must not discard the
 * snapshot or silently replace the session with a clean checkout.
 */
export const MIN_COMPATIBLE_RUNTIME_VERSION = MIN_COMPATIBLE_RUNTIME_GENERATION;

/**
 * The image floor for a session on `harness`. The global floor retires
 * runtimes no session can boot any more; a harness whose runtime support
 * arrived later names its own generation in the manifest, so its sessions
 * skip older images without retiring any other session's images or
 * snapshots.
 */
export function minCompatibleRuntimeVersionFor(
  harness: HarnessId,
  modelProvider?: string,
  injectedProviders: Iterable<string> = []
): number {
  return Math.max(
    MIN_COMPATIBLE_RUNTIME_VERSION,
    HARNESS_MIN_RUNTIME_GENERATION[harness] ?? 0,
    providerRuntimeFloor([modelProvider ?? "", ...injectedProviders])
  );
}

/** The highest per-provider runtime floor among `providers`; providers without one add none. */
export function providerRuntimeFloor(providers: Iterable<string>): number {
  let floor = 0;
  for (const provider of providers) {
    if (Object.hasOwn(PROVIDER_MIN_RUNTIME_GENERATION, provider)) {
      floor = Math.max(floor, PROVIDER_MIN_RUNTIME_GENERATION[provider] ?? 0);
    }
  }
  return floor;
}

/**
 * The providers with a runtime floor whose credentials or managed config are in a launch env,
 * read from the catalog's env var names (API key and keyless account fields). A session of any
 * model provider can receive another provider's credentials, so the floor follows the env.
 */
export function floorProvidersInEnv(env: Record<string, string> | undefined): string[] {
  if (!env) return [];
  return Object.keys(PROVIDER_MIN_RUNTIME_GENERATION).filter((provider) =>
    providerEnvNames(provider).some((name) => Object.hasOwn(env, name))
  );
}

/** Env var names the catalog injects for a provider's API key and keyless account config. */
export function providerEnvNames(provider: string): string[] {
  const definition = getModelProvider(provider);
  return [...(definition?.apiKey?.fields ?? []), ...(definition?.subscription?.fields ?? [])]
    .map((field) => field.envVar)
    .filter((name): name is string => name !== undefined);
}

/** A copy of `env` without the catalog env vars of `providers`. */
export function omitProviderEnv(
  env: Record<string, string> | undefined,
  providers: readonly string[]
): Record<string, string> | undefined {
  if (!env || providers.length === 0) return env;
  const omitted = new Set(providers.flatMap(providerEnvNames));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !omitted.has(name)));
}

/**
 * Parse the numeric prefix of a SANDBOX_VERSION ("v53-list-native-runtime"
 * → 53). Returns null when unparseable — callers fail closed: registration
 * rejects the callback, and spawn selection treats the image as below the
 * floor.
 */
export function parseRuntimeVersionNumber(runtimeVersion: string): number | null {
  const match = /^v(\d+)/.exec(runtimeVersion);
  return match ? Number.parseInt(match[1], 10) : null;
}
