import type { SandboxEvent } from "@open-inspect/shared/types/sandbox-events";
import type { SandboxGeneration } from "../sandbox/lifecycle/ports";
import type { EventRepository } from "./event-repository";
import type { SessionMessenger } from "./messenger";

export type SessionWarningEvent = Extract<SandboxEvent, { type: "warning" }>;

/** A warning about one prompt carries its message id, so its completion can show it. */
export interface SessionWarningTarget {
  scope: SessionWarningEvent["scope"];
  messageId?: string;
}

/** Says that a fresh sandbox replaced one generation's state, at most once for it. */
export function stateDiscardedWarning(replaced: SandboxGeneration): {
  message: string;
  eventId: string;
} {
  return {
    message:
      "A fresh sandbox was requested without restoring the previous state. Uncommitted changes and earlier conversation context will not be carried over.",
    eventId: `sandbox-state-discarded:${replaced.sandboxId}:${replaced.createdAt}`,
  };
}

/**
 * Persist a warning in the existing timeline format, so disconnected clients
 * see it too. Synchronous, so it can commit with the state it reports.
 * Returns the event to broadcast, or null when it was already recorded.
 */
export function persistSessionWarning(
  events: Pick<EventRepository, "createEventIfAbsent">,
  message: string,
  eventId: string,
  now: number,
  { scope, messageId }: SessionWarningTarget = { scope: "provider" }
): SessionWarningEvent | null {
  const event: SessionWarningEvent = {
    type: "warning",
    scope,
    ...(messageId ? { messageId } : {}),
    message,
    timestamp: now / 1000,
  };
  const created = events.createEventIfAbsent({
    id: eventId,
    type: "warning",
    data: JSON.stringify(event),
    messageId: messageId ?? null,
    createdAt: now,
  });
  return created ? event : null;
}

/** Persist in the existing timeline format so disconnected clients see the warning too. */
export function recordSessionWarning(
  events: EventRepository,
  messenger: Pick<SessionMessenger, "broadcast">,
  message: string,
  eventId: string,
  target?: SessionWarningTarget
): void {
  const event = persistSessionWarning(events, message, eventId, Date.now(), target);
  if (event) messenger.broadcast({ type: "sandbox_event", event });
}
