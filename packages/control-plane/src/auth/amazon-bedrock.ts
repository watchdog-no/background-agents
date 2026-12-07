/**
 * Amazon Bedrock request helpers shared by the credential validator and the classification
 * client: the structural check of stored fields and endpoint construction. Hosts are built from a
 * validated region only, so nothing user-shaped can redirect a request.
 */

import {
  BEDROCK_DEFAULT_REGION,
  BEDROCK_REGION_PATTERN,
  bedrockInferenceModelId,
  type ApiKeyFieldValue,
} from "@open-inspect/shared/model-providers";

export type BedrockFields = Record<string, ApiKeyFieldValue>;

/**
 * Generous cap on a key's length. AWS does not document the key format, so nothing else about the
 * key is checked: a wrong key is caught by Verify and by the first request.
 */
export const BEDROCK_API_KEY_MAX_LENGTH = 4096;

/** A configuration problem, worded for the person filling in the form. */
export function checkBedrockRegion(region: ApiKeyFieldValue | undefined): string | null {
  if (region === undefined || region === "") return null;
  if (typeof region !== "string" || !BEDROCK_REGION_PATTERN.test(region)) {
    return "Region must be an AWS region such as us-east-1";
  }
  return null;
}

/** The non-secret keyless fields: only the region. */
export function checkBedrockConfigFields(fields: BedrockFields): string | null {
  return checkBedrockRegion(fields.region);
}

/**
 * Synchronous save-time check of Bedrock API key fields. Only fields present are checked, so a
 * partial update (PATCH) is validated as given. Null when acceptable.
 */
export function checkBedrockApiKeyFields(fields: BedrockFields): string | null {
  const key = fields.apiKey;
  if (key !== undefined) {
    if (typeof key !== "string" || key.length === 0) return "The Bedrock API key is required";
    if (/\s/.test(key)) return "The Bedrock API key must not contain spaces or line breaks";
    if (!/^[\x21-\x7e]+$/.test(key)) return "The Bedrock API key must be plain ASCII";
    if (key.length > BEDROCK_API_KEY_MAX_LENGTH) return "The Bedrock API key is too long";
  }
  return checkBedrockConfigFields(fields);
}

/** The stored region, or the default when unset; null when the stored value is not a region. */
export function bedrockRegion(fields: BedrockFields): string | null {
  const region = fields.region;
  const resolved = typeof region === "string" && region ? region : BEDROCK_DEFAULT_REGION;
  return BEDROCK_REGION_PATTERN.test(resolved) ? resolved : null;
}

/** Control-plane endpoint host, used by Verify (`ListFoundationModels`). */
export function bedrockControlUrl(region: string, path: string): string | null {
  if (!BEDROCK_REGION_PATTERN.test(region)) return null;
  return `https://bedrock.${region}.amazonaws.com${path}`;
}

/**
 * Runtime `Converse` URL. The catalog id is mapped to the region's inference profile where one is
 * needed, and (it contains ":") URL-encoded as one path segment.
 */
export function bedrockConverseUrl(region: string, modelId: string): string | null {
  if (!BEDROCK_REGION_PATTERN.test(region) || !modelId) return null;
  const id = bedrockInferenceModelId(modelId, region);
  return `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(id)}/converse`;
}

/** Read at most `maxBytes` of a response body as text, then stop. */
export async function readCappedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    // A failed read just ends the sample.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(Math.min(total, maxBytes));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.length;
    if (offset >= bytes.length) break;
  }
  return new TextDecoder().decode(bytes);
}
