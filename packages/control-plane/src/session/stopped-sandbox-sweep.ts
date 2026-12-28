/**
 * Deletion of stopped sandboxes that nobody returned to.
 *
 * On a provider that keeps a stopped sandbox's disk until told otherwise, an
 * idle session's disk is billed indefinitely. The provider's own listing
 * drives the sweep, so it also finds sandboxes that no session tracks any more.
 *
 * The session decides and the sweep deletes. A session that lets go of its
 * sandbox forgets the handle in the same synchronous step that checks for
 * work, before anything is deleted. A prompt therefore either comes first and
 * keeps the sandbox, or comes later and starts a fresh one; it never waits on a
 * deletion or resumes a sandbox that is being deleted. If the deletion then
 * fails, the next sweep finds a sandbox its session no longer references and
 * tries again.
 */

import { z } from "zod";
import { errorMessage } from "../image-builds/errors";
import type { Logger } from "../logger";
import type { StoppedSandbox, StoppedSandboxInventory } from "../sandbox/provider";
import { SessionInternalPaths, sandboxExpiryOutcomeSchema } from "./contracts";
import type { SandboxExpiryOutcome } from "../sandbox/lifecycle/ports";
import type { SessionRuntimeClient } from "./runtime-client";

/** Offset from the other jobs' crons so no two fire together. */
export const STOPPED_SANDBOX_SWEEP_CRON = "53 * * * *";

/** How often STOPPED_SANDBOX_SWEEP_CRON fires. */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Max sandboxes to look at per sweep; a larger fleet is spread over several. */
const SWEEP_LIMIT = 200;

/** Sandboxes handled at once, bounding both open session runtimes and provider calls. */
const SWEEP_CONCURRENCY = 10;

const LIST_TIMEOUT_MS = 60_000;
const SESSION_TIMEOUT_MS = 10_000;
const DELETE_TIMEOUT_MS = 30_000;

/**
 * How long ago a sandbox with no session must have last started before it is
 * deleted. A launch in progress takes minutes. The rest is time for an operator
 * to notice a control plane running against missing or empty session storage,
 * which makes every sandbox look like this.
 */
export const MISSING_SESSION_MIN_AGE_MS = 24 * 60 * 60 * 1000;

const expiryResponseSchema = z.object({ outcome: sandboxExpiryOutcomeSchema });

/** `missing` is not the session's answer: a 404 means there is no session. */
export type SandboxExpiryReply = SandboxExpiryOutcome | "missing";

/** Asks one session to let go of a stopped sandbox. */
export interface SandboxExpiryClient {
  expireSandbox(sessionId: string, providerObjectId: string): Promise<SandboxExpiryReply>;
}

/** Calls a session runtime's sandbox expiry route and validates its reply. */
export class SessionSandboxExpiryClient implements SandboxExpiryClient {
  constructor(private readonly sessions: SessionRuntimeClient) {}

  async expireSandbox(sessionId: string, providerObjectId: string): Promise<SandboxExpiryReply> {
    const response = await this.sessions.fetch(sessionId, SessionInternalPaths.expireSandbox, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerObjectId }),
      signal: AbortSignal.timeout(SESSION_TIMEOUT_MS),
    });
    if (response.status === 404) return "missing";
    if (!response.ok) throw new Error(`Sandbox expiry failed with status ${response.status}`);

    const parsed = expiryResponseSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("Sandbox expiry returned an unrecognized outcome");
    return parsed.data.outcome;
  }
}

export interface StoppedSandboxSweepResult {
  /** Stopped sandboxes the provider listed. */
  stopped: number;
  /** How many of them this run looked at. */
  examined: number;
  /** Deleted because its session's retention ended. */
  expired: number;
  /** Deleted because its session exists but no longer references it. */
  unreferenced: number;
  /** Deleted because it has no session. */
  missing: number;
  /** Kept: still within its session's retention. */
  retained: number;
  /** Kept: its session has work or an unfinished lifecycle operation. */
  inUse: number;
  /** Kept: has no session, but started within MISSING_SESSION_MIN_AGE_MS. */
  tooRecent: number;
  errored: number;
}

type SweptOutcome = "expired" | "unreferenced" | "missing" | "retained" | "inUse" | "tooRecent";

export class StoppedSandboxSweep {
  constructor(
    private readonly inventory: StoppedSandboxInventory,
    private readonly client: SandboxExpiryClient,
    private readonly log: Logger,
    private readonly limit: number = SWEEP_LIMIT
  ) {}

  async run(now: number): Promise<StoppedSandboxSweepResult> {
    const result: StoppedSandboxSweepResult = {
      stopped: 0,
      examined: 0,
      expired: 0,
      unreferenced: 0,
      missing: 0,
      retained: 0,
      inUse: 0,
      tooRecent: 0,
      errored: 0,
    };

    let stopped: StoppedSandbox[];
    try {
      stopped = await this.inventory.listStopped(AbortSignal.timeout(LIST_TIMEOUT_MS));
    } catch (error) {
      this.log.error("Stopped sandbox sweep could not list sandboxes", {
        event: "scheduler.stopped_sandbox_sweep_list_failed",
        error: errorMessage(error),
      });
      return result;
    }
    if (stopped.length === 0) return result;

    const batch = this.batchFor(stopped, now);
    result.stopped = stopped.length;
    result.examined = batch.length;

    for (let start = 0; start < batch.length; start += SWEEP_CONCURRENCY) {
      const group = batch.slice(start, start + SWEEP_CONCURRENCY);
      const outcomes = await Promise.allSettled(
        group.map((sandbox) => this.sweepOne(sandbox, now))
      );
      for (const [index, outcome] of outcomes.entries()) {
        if (outcome.status === "fulfilled") {
          result[outcome.value] += 1;
          continue;
        }
        result.errored += 1;
        this.log.warn("Stopped sandbox could not be swept", {
          event: "scheduler.stopped_sandbox_sweep_failed",
          session_id: group[index]!.sessionId,
          provider_object_id: group[index]!.providerObjectId,
          error: errorMessage(outcome.reason),
        });
      }
    }

    this.log.info("Stopped sandbox sweep completed", {
      event: "scheduler.stopped_sandbox_sweep",
      stopped: result.stopped,
      examined: result.examined,
      expired: result.expired,
      unreferenced: result.unreferenced,
      missing: result.missing,
      retained: result.retained,
      in_use: result.inUse,
      too_recent: result.tooRecent,
      errored: result.errored,
    });

    // Every sandbox left behind keeps costing money, and a missing permission
    // looks exactly like this, so it must not read as routine. Retained
    // sandboxes say nothing about whether deletion works.
    if (result.errored > 0 && result.expired + result.unreferenced + result.missing === 0) {
      this.log.error("Stopped sandbox sweep made no progress", {
        event: "scheduler.stopped_sandbox_sweep_stalled",
        examined: result.examined,
        errored: result.errored,
      });
    }
    return result;
  }

  /**
   * Most listed sandboxes are normally still retained, so always taking the
   * first `limit` could look at the same ones forever. Each run takes the next
   * window of a stable order instead. A fleet that changes size shifts the
   * windows, so some sandboxes wait longer than one full round.
   */
  private batchFor(stopped: StoppedSandbox[], now: number): StoppedSandbox[] {
    if (stopped.length <= this.limit) return stopped;
    const ordered = [...stopped].sort((a, b) => (a.providerObjectId < b.providerObjectId ? -1 : 1));
    const start = (Math.floor(now / SWEEP_INTERVAL_MS) * this.limit) % ordered.length;
    return [...ordered.slice(start), ...ordered.slice(0, start)].slice(0, this.limit);
  }

  private async sweepOne(sandbox: StoppedSandbox, now: number): Promise<SweptOutcome> {
    const reply = await this.client.expireSandbox(sandbox.sessionId, sandbox.providerObjectId);
    if (reply === "retained") return "retained";
    if (reply === "in_use") return "inUse";
    if (
      reply === "missing" &&
      (sandbox.lastStartedAtMs === null ||
        now - sandbox.lastStartedAtMs < MISSING_SESSION_MIN_AGE_MS)
    )
      return "tooRecent";

    await this.inventory.delete(sandbox.providerObjectId, AbortSignal.timeout(DELETE_TIMEOUT_MS));
    this.log.info("Stopped sandbox deleted", {
      event: "scheduler.stopped_sandbox_deleted",
      session_id: sandbox.sessionId,
      provider_object_id: sandbox.providerObjectId,
      reason: reply,
    });
    return reply;
  }
}
