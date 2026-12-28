/**
 * How long a stopped sandbox is kept for a follow-up before it is deleted.
 * Applies only to providers whose stopped sandboxes this deployment has to
 * delete itself; see `StoppedSandboxInventory` in `../provider.ts`.
 */

import type { SessionStatus, SpawnSource } from "@open-inspect/shared/types/sessions";

export interface SandboxRetentionConfig {
  /** How long a session someone may return to keeps its stopped sandbox, in ms. */
  retentionMs: number;
  /**
   * The same for sessions started without a person waiting, and for archived
   * and cancelled ones, in ms. Never exceeds retentionMs.
   */
  unattendedRetentionMs: number;
}

export const DEFAULT_SANDBOX_RETENTION_CONFIG: SandboxRetentionConfig = {
  retentionMs: 7 * 24 * 60 * 60 * 1000, // 7 days
  unattendedRetentionMs: 60 * 60 * 1000, // 1 hour
};

export const MIN_SANDBOX_RETENTION_MS = 60_000;

/**
 * Whether a session gets the longer retention. Unlike
 * the idle policy, agent-created children count as attended: resuming a child
 * for its parent's follow-up is cheap, but deleting it loses its uncommitted
 * work, and the parent may be a session someone returns to days later.
 */
const EXPECTS_FOLLOW_UP: Record<SpawnSource, boolean> = {
  user: true,
  "slack-bot": true,
  "linear-bot": true,
  agent: true,
  "github-bot": false,
  automation: false,
};

/**
 * When a stopped sandbox may be deleted. An archived or cancelled session's
 * window also starts no earlier than its last change, so archiving a session
 * whose sandbox stopped long ago still leaves time to undo it.
 */
export function retentionEndsAt(
  session: { status: SessionStatus; spawn_source: SpawnSource; updated_at: number },
  stoppedAtMs: number,
  config: SandboxRetentionConfig
): number {
  if (session.status === "archived" || session.status === "cancelled") {
    return Math.max(stoppedAtMs, session.updated_at) + config.unattendedRetentionMs;
  }
  return (
    stoppedAtMs +
    (EXPECTS_FOLLOW_UP[session.spawn_source] ? config.retentionMs : config.unattendedRetentionMs)
  );
}
