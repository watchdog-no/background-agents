import { describe, expect, it, vi } from "vitest";
import { createTestBackgroundTasks } from "../background-tasks.test-support";
import { createLogger } from "../logger";
import { createMockSession } from "../sandbox/lifecycle/test-helpers";
import type { ArtifactRepository } from "./artifact-repository";
import type { MessageRepository } from "./message-repository";
import type { SessionRuntimeClient } from "./runtime-client";
import type { SessionCoreRepository } from "./session-core-repository";
import type { SessionMessenger } from "./messenger";
import { SessionStatusService } from "./session-status-service";

function harness() {
  const repository = {
    getSession: () => createMockSession(),
    updateSessionStatus: vi.fn(),
  };
  const statusProjection = { project: vi.fn(async () => true) };
  const service = new SessionStatusService(
    createTestBackgroundTasks(),
    createLogger("control-plane"),
    repository as unknown as SessionCoreRepository,
    {} as MessageRepository,
    {} as ArtifactRepository,
    { getSessionTotals: vi.fn() },
    { broadcast: vi.fn(), sendToSandbox: vi.fn() } as SessionMessenger,
    { finalizeChildAdmission: vi.fn(), updateMetrics: vi.fn() },
    statusProjection,
    { fetch: vi.fn() } as SessionRuntimeClient
  );
  return { service, repository, statusProjection };
}

describe("SessionStatusService.transition", () => {
  it("keeps local write failures as promise rejections", async () => {
    const h = harness();
    h.repository.updateSessionStatus.mockImplementation(() => {
      throw new Error("local status write failed");
    });

    await expect(h.service.transition("archived")).rejects.toThrow("local status write failed");
    expect(h.statusProjection.project).not.toHaveBeenCalled();
  });
});

describe("SessionStatusService.beginTransition", () => {
  it("throws a local write failure synchronously without starting projection", () => {
    const h = harness();
    h.repository.updateSessionStatus.mockImplementation(() => {
      throw new Error("local status write failed");
    });

    expect(() => h.service.beginTransition("archived")).toThrow("local status write failed");
    expect(h.statusProjection.project).not.toHaveBeenCalled();
  });
});

describe("SessionStatusService.reconcileAfterExecution", () => {
  it("projects a finished turn's metrics even when a queued prompt keeps the session active", async () => {
    const backgroundTasks = createTestBackgroundTasks();
    const failedTurn = { messageId: "m-1", failedAt: 10, reason: "Stopped", costUsd: 0.5 };
    const updateMetrics = vi.fn(async () => true);
    const service = new SessionStatusService(
      backgroundTasks,
      createLogger("control-plane"),
      {
        getSession: () => createMockSession({ status: "active" }),
        updateSessionStatus: vi.fn(),
        listDailyCosts: () => [],
      } as unknown as SessionCoreRepository,
      {
        getPendingOrProcessingCount: () => 1,
        getMessageCount: () => 2,
        getActiveDurationMs: () => 0,
        listDailyTurnOutcomes: () => [],
        listFailedTurns: () => [failedTurn],
      } as unknown as MessageRepository,
      { listArtifacts: () => [] } as unknown as ArtifactRepository,
      {
        getSessionTotals: () => ({
          rowCount: 0,
          inputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          totalTokens: null,
        }),
      },
      { broadcast: vi.fn(), sendToSandbox: vi.fn() } as SessionMessenger,
      { finalizeChildAdmission: vi.fn(), updateMetrics },
      { project: vi.fn(async () => true) },
      { fetch: vi.fn() } as SessionRuntimeClient
    );

    await service.reconcileAfterExecution(false);
    await backgroundTasks.settle();

    expect(updateMetrics).toHaveBeenCalledTimes(1);
    expect(updateMetrics).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ failedTurns: [failedTurn] })
    );
  });
});
