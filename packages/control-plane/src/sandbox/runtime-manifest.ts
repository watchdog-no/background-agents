import runtimeManifest from "../../../sandbox-runtime/src/sandbox_runtime/runtime_manifest.json";

const parsedGeneration = /^v(\d+)/.exec(runtimeManifest.runtimeVersion)?.[1];
if (Number(parsedGeneration) !== runtimeManifest.generation) {
  throw new Error("Sandbox runtime manifest version and generation disagree");
}

export const SANDBOX_RUNTIME_VERSION = runtimeManifest.runtimeVersion;
export const SANDBOX_RUNTIME_GENERATION = runtimeManifest.generation;
export const MIN_COMPATIBLE_RUNTIME_GENERATION = runtimeManifest.minimumCompatibleGeneration;
export const MIN_SHUTDOWN_PROTOCOL_RUNTIME_GENERATION =
  runtimeManifest.minimumPreservationGeneration;
export const MIN_REBUILD_RUNTIME_GENERATION = runtimeManifest.minimumRebuildGeneration;
/** Per-harness image floors; see minCompatibleRuntimeVersionFor in image-builds/model.ts. */
export const HARNESS_MIN_RUNTIME_GENERATION: Readonly<Partial<Record<string, number>>> =
  runtimeManifest.harnessMinimumGeneration;
/**
 * First runtime generation that supports each model provider whose credentials the runtime must
 * translate (google-vertex: a credentials file from GOOGLE_VERTEX_CREDENTIALS_JSON; amazon-bedrock:
 * the OpenCode provider settings from AWS_BEARER_TOKEN_BEDROCK and AWS_BEDROCK_REGION). Applies
 * only to sessions whose model provider is listed or whose env holds its credentials, and only where
 * it is above the harness floor: the highest floor wins. Defined once: image selection and builds
 * both read it.
 */
export const PROVIDER_MIN_RUNTIME_GENERATION: Readonly<Partial<Record<string, number>>> = {
  "google-vertex": 82,
  "amazon-bedrock": 83,
};
for (const [provider, generation] of Object.entries(PROVIDER_MIN_RUNTIME_GENERATION)) {
  if ((generation ?? 0) > SANDBOX_RUNTIME_GENERATION) {
    throw new Error(`Runtime floor of ${provider} is above the current sandbox runtime generation`);
  }
}
