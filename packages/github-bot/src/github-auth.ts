import { DEFAULT_APP_NAME } from "@open-inspect/shared/app-name";
import { encodeRepositoryPathSegments } from "@open-inspect/shared/types/repositories";
import { z } from "zod";
import { pullRequestResponseSchema, type PullRequestResponse } from "./payload-schemas";

export const GITHUB_API_REQUEST_TIMEOUT_MS = 10_000;

const collaboratorPermissionResponseSchema = z.object({
  permission: z.string(),
});

const installationTokenResponseSchema = z.object({
  token: z.string(),
});

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  installationId: string;
  /** User-Agent header sent on outbound GitHub API requests. */
  userAgent?: string;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const base64 = btoa(String.fromCharCode(...bytes));
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function parsePemPrivateKey(pem: string): Uint8Array {
  const pemContents = pem
    .replace(/-----BEGIN RSA PRIVATE KEY-----/g, "")
    .replace(/-----END RSA PRIVATE KEY-----/g, "")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");

  const binaryString = atob(pemContents);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const keyData = parsePemPrivateKey(pem);
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      keyData,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } catch {
    throw new Error(
      "Unable to import private key. Ensure it is in PKCS#8 format. " +
        "Convert with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in key.pem -out key-pkcs8.pem"
    );
  }
}

export async function generateAppJwt(appId: string, privateKey: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const payload = { iat: now - 60, exp: now + 600, iss: appId };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const key = await importPrivateKey(privateKey);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function getInstallationToken(
  jwt: string,
  installationId: string,
  userAgent: string
): Promise<string> {
  const url = `https://api.github.com/app/installations/${installationId}/access_tokens`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": userAgent,
    },
    signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Failed to get installation token: ${response.status} ${error}`);
  }

  let raw: unknown;
  try {
    raw = await response.json();
  } catch {
    throw new Error("Failed to get installation token: invalid response");
  }

  const parsed = installationTokenResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error("Failed to get installation token: invalid response");
  }
  return parsed.data.token;
}

export async function generateInstallationToken(config: GitHubAppConfig): Promise<string> {
  const jwt = await generateAppJwt(config.appId, config.privateKey);
  return getInstallationToken(jwt, config.installationId, config.userAgent || DEFAULT_APP_NAME);
}

const WRITE_PERMISSIONS = new Set(["write", "maintain", "admin"]);

export interface PermissionCheckResult {
  hasPermission: boolean;
  error?: boolean;
}

export async function checkSenderPermission(
  token: string,
  owner: string,
  repo: string,
  username: string,
  userAgent: string = DEFAULT_APP_NAME
): Promise<PermissionCheckResult> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(username)}/permission`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": userAgent,
        },
        signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
      }
    );
    if (!response.ok) return { hasPermission: false, error: true };
    const parsed = collaboratorPermissionResponseSchema.safeParse(await response.json());
    if (!parsed.success) return { hasPermission: false, error: true };
    const data = parsed.data;
    return { hasPermission: WRITE_PERMISSIONS.has(data.permission) };
  } catch {
    return { hasPermission: false, error: true };
  }
}

/** Reads one pull request; null when it cannot be read or parsed. */
export async function fetchPullRequest(
  token: string,
  owner: string,
  repo: string,
  pullNumber: number,
  userAgent: string = DEFAULT_APP_NAME
): Promise<PullRequestResponse | null> {
  const repositoryPath = encodeRepositoryPathSegments({ repoOwner: owner, repoName: repo });
  try {
    const response = await fetch(
      `https://api.github.com/repos/${repositoryPath}/pulls/${pullNumber}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": userAgent,
        },
        signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
      }
    );
    if (!response.ok) return null;
    const parsed = pullRequestResponseSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function postReaction(
  token: string,
  url: string,
  content: string,
  userAgent: string = DEFAULT_APP_NAME
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({ content }),
      signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function postIssueComment(
  token: string,
  url: string,
  body: string,
  userAgent: string = DEFAULT_APP_NAME
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": userAgent,
      },
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export type CommitStatusState = "pending" | "success" | "failure" | "error";

function githubJsonHeaders(token: string, userAgent: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": userAgent,
  };
}

/** Write a commit status. Returns the HTTP status, or null when the request did not complete. */
export async function postCommitStatus(
  token: string,
  params: {
    repositoryPath: string;
    sha: string;
    state: CommitStatusState;
    context: string;
    description: string;
    targetUrl: string;
  },
  userAgent: string = DEFAULT_APP_NAME
): Promise<number | null> {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${params.repositoryPath}/statuses/${params.sha}`,
      {
        method: "POST",
        headers: githubJsonHeaders(token, userAgent),
        body: JSON.stringify({
          state: params.state,
          context: params.context,
          description: params.description,
          target_url: params.targetUrl,
        }),
        signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
      }
    );
    await response.body?.cancel();
    return response.status;
  } catch {
    return null;
  }
}

const commitStatusesResponseSchema = z.array(
  z.object({ context: z.string(), state: z.string(), target_url: z.string().nullable() })
);

/** Statuses of one commit read per page: GitHub lists them newest first. */
const COMMIT_STATUS_READ_PAGE_SIZE = 100;

/** Pages read before giving up: GitHub caps a commit at 1000 statuses, so this reaches them all. */
const COMMIT_STATUS_READ_MAX_PAGES = 10;

export interface LatestCommitStatus {
  state: string;
  targetUrl: string | null;
}

/**
 * The newest status `context` has on a commit: null when the commit has none, undefined when a
 * page could not be read. Other contexts' statuses written since push it down the newest-first
 * listing, so later pages are read until it is found.
 */
export async function readLatestCommitStatus(
  token: string,
  params: { repositoryPath: string; sha: string; context: string },
  userAgent: string = DEFAULT_APP_NAME
): Promise<LatestCommitStatus | null | undefined> {
  try {
    for (let page = 1; page <= COMMIT_STATUS_READ_MAX_PAGES; page++) {
      const response = await fetch(
        `https://api.github.com/repos/${params.repositoryPath}/commits/${params.sha}/statuses?per_page=${COMMIT_STATUS_READ_PAGE_SIZE}&page=${page}`,
        {
          headers: githubJsonHeaders(token, userAgent),
          signal: AbortSignal.timeout(GITHUB_API_REQUEST_TIMEOUT_MS),
        }
      );
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      const parsed = commitStatusesResponseSchema.safeParse(await response.json());
      if (!parsed.success) return undefined;
      const latest = parsed.data.find((status) => status.context === params.context);
      if (latest) return { state: latest.state, targetUrl: latest.target_url };
      if (parsed.data.length < COMMIT_STATUS_READ_PAGE_SIZE) return null;
    }
    return null;
  } catch {
    return undefined;
  }
}
