/**
 * Google Vertex AI request helpers shared by the credential validator and the classification
 * client: endpoint construction, label encoding, and the structural check of stored fields.
 */

import {
  VERTEX_DEFAULT_LOCATION,
  type ApiKeyFieldValue,
} from "@open-inspect/shared/model-providers";
import { parseServiceAccountJson } from "./google-service-account";

/** Host label of a location: lowercase words and digits joined by hyphens ("us-central1"). */
const LOCATION_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** GCP project ids (and domain-scoped ids "example.com:project"). */
const PROJECT_PATTERN = /^[a-z][a-z0-9.:-]{2,98}[a-z0-9]$/;
/** Model ids as the catalog spells them ("claude-sonnet-5-5@default", "gemini-4-hydrogen"). */
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;

export const VERTEX_ANTHROPIC_VERSION = "vertex-2023-10-16";
export const VERTEX_LABELS_HEADER = "X-Vertex-AI-Labels";
/**
 * Gemini model used to check a service account: `countTokens` costs nothing and needs only the
 * Vertex AI User role. Must be a shipped catalog id (a test asserts it).
 */
export const VERTEX_VALIDATION_MODEL = "gemini-4-hydrogen";

export type VertexFields = Record<string, ApiKeyFieldValue>;

export interface VertexTarget {
  project: string;
  location: string;
}

/** A configuration problem, worded for the person filling in the form. */
export function checkVertexConfigFields(fields: VertexFields): string | null {
  const { project, location } = fields;
  if (project !== undefined && (typeof project !== "string" || !PROJECT_PATTERN.test(project))) {
    return "Project ID must be a Google Cloud project id such as my-project-123";
  }
  if (
    location !== undefined &&
    location !== "" &&
    (typeof location !== "string" || !LOCATION_PATTERN.test(location))
  ) {
    return 'Location must be "global" or a region such as us-central1';
  }
  return null;
}

/**
 * Synchronous save-time check of Vertex service-account fields. Only fields present are checked,
 * so a partial update (PATCH) is validated as given. Null when acceptable.
 */
export function checkVertexServiceAccountFields(fields: VertexFields): string | null {
  const json = fields.serviceAccountJson;
  if (json !== undefined) {
    if (typeof json !== "string") return "The service account JSON must be text";
    const parsed = parseServiceAccountJson(json);
    if (!parsed.ok) return parsed.error;
  }
  return checkVertexConfigFields(fields);
}

/** Project and location of stored fields; location defaults to the global endpoint. */
export function vertexTarget(fields: VertexFields): VertexTarget | null {
  const project = fields.project;
  const location = fields.location;
  if (typeof project !== "string" || !project) return null;
  const resolved = typeof location === "string" && location ? location : VERTEX_DEFAULT_LOCATION;
  if (checkVertexConfigFields({ project, location: resolved })) return null;
  return { project, location: resolved };
}

/** Multi-region locations are served from `.rep.googleapis.com` hosts. */
const MULTI_REGION_LOCATIONS: ReadonlySet<string> = new Set(["us", "eu"]);

function host(location: string): string {
  if (location === VERTEX_DEFAULT_LOCATION) return "aiplatform.googleapis.com";
  if (MULTI_REGION_LOCATIONS.has(location)) return `aiplatform.${location}.rep.googleapis.com`;
  return `${location}-aiplatform.googleapis.com`;
}

/**
 * URL of a publisher model method, e.g. `generateContent` or `rawPredict`. Returns null for a
 * model id that is not a plain id, so nothing user-shaped can alter the path.
 */
export function vertexModelUrl(
  target: VertexTarget,
  publisher: "google" | "anthropic",
  model: string,
  method: string
): string | null {
  if (!MODEL_PATTERN.test(model)) return null;
  return (
    `https://${host(target.location)}/v1/projects/${encodeURIComponent(target.project)}` +
    `/locations/${target.location}/publishers/${publisher}/models/${model}:${method}`
  );
}

/** The labels stored in the credential as a plain string map, or undefined when none. */
export function vertexLabels(fields: VertexFields): Record<string, string> | undefined {
  const labels = fields.labels;
  if (typeof labels !== "object" || labels === null) return undefined;
  return Object.keys(labels).length > 0 ? labels : undefined;
}

/** `X-Vertex-AI-Labels` header value: standard base64 of the labels as a JSON object. */
export function encodeVertexLabelsHeader(labels: Record<string, string>): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(labels))));
}

/** Claude models are served by the anthropic publisher; every other catalog model is Gemini. */
export function isVertexClaudeModel(model: string): boolean {
  return model.startsWith("claude-");
}
