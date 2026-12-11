import {
  sessionArchiveResponseSchema,
  type SessionArchiveOutcome,
} from "@open-inspect/shared/types/session-archive";
import { toast } from "sonner";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { sessionActionErrorMessage } from "./session-action-error";

const ARCHIVE_SESSION_FALLBACK_ERROR = "Failed to archive session";

const ARCHIVE_REFUSAL_MESSAGES: Partial<Record<SessionArchiveOutcome, string>> = {
  skipped_queued_work: "Cannot archive a session with queued work",
  skipped_cancelled: "Cancelled sessions cannot be archived",
};

async function archiveSessionErrorMessage(response: Response): Promise<string> {
  if (response.status === 403) {
    return sessionActionErrorMessage(response, ARCHIVE_SESSION_FALLBACK_ERROR);
  }

  if (response.status >= 400 && response.status < 500) {
    const body: unknown = await response.json().catch(() => null);
    if (
      body &&
      typeof body === "object" &&
      "error" in body &&
      typeof body.error === "string" &&
      body.error.trim()
    ) {
      return body.error.trim();
    }

    const parsedOutcome = sessionArchiveResponseSchema.safeParse(body);
    if (parsedOutcome.success) {
      return ARCHIVE_REFUSAL_MESSAGES[parsedOutcome.data.outcome] ?? ARCHIVE_SESSION_FALLBACK_ERROR;
    }
  }

  return ARCHIVE_SESSION_FALLBACK_ERROR;
}

/**
 * Archives a session via the API.
 *
 * Returns `true` when the request succeeds. Callers are responsible for
 * updating any client-side caches or navigation state.
 */
export async function archiveSession(sessionId: string): Promise<boolean> {
  try {
    const response = await browserApiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
      {
        method: "POST",
      }
    );
    if (!response.ok) {
      toast.error(await archiveSessionErrorMessage(response));
      return false;
    }

    return true;
  } catch {
    toast.error(ARCHIVE_SESSION_FALLBACK_ERROR);
    return false;
  }
}
