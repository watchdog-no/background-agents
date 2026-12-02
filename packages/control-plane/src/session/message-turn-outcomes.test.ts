import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MS_PER_DAY } from "../db/utc-day";
import { createNodeSqlStorage } from "../node/sqlite-storage";
import { EventRepository } from "./event-repository";
import { getTurnFailureReason, MessageRepository } from "./message-repository";
import { initSchema } from "./schema";
import { SessionAttachmentRepository } from "./session-attachment-repository";
import type { SqlStorage } from "./sql-storage";

const DAY = 20_000;

const databases: DatabaseSync[] = [];

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function messagesWithStorage() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  const { sql } = createNodeSqlStorage(db);
  initSchema(sql);
  sql.exec(
    "INSERT INTO participants (id, user_id, role, joined_at) VALUES ('author', 'user', 'owner', 1)"
  );
  const transaction = <T>(closure: () => T) => closure();
  const repository = new MessageRepository(
    sql,
    transaction,
    new SessionAttachmentRepository(sql),
    new EventRepository(sql, transaction)
  );
  return { sql, repository };
}

function insertMessage(
  sql: SqlStorage,
  message: {
    id: string;
    status: "pending" | "processing" | "completed" | "failed";
    completedAt?: number | null;
    error?: string | null;
    costUsd?: number;
  }
) {
  sql.exec(
    `INSERT INTO messages
       (id, author_id, content, source, status, error_message, reported_cost_usd, created_at,
        completed_at)
     VALUES (?, 'author', 'prompt', 'web', ?, ?, ?, 1, ?)`,
    message.id,
    message.status,
    message.error ?? null,
    message.costUsd ?? 0,
    message.completedAt ?? null
  );
}

describe("MessageRepository turn outcomes", () => {
  it("counts finished turns on the UTC day they finished, with the failed ones and their cost", () => {
    const { sql, repository } = messagesWithStorage();
    insertMessage(sql, { id: "a", status: "completed", completedAt: DAY * MS_PER_DAY, costUsd: 1 });
    insertMessage(sql, {
      id: "b",
      status: "failed",
      completedAt: (DAY + 1) * MS_PER_DAY - 1,
      error: "boom",
      costUsd: 0.5,
    });
    insertMessage(sql, {
      id: "c",
      status: "failed",
      completedAt: (DAY + 1) * MS_PER_DAY,
      error: "boom",
      costUsd: 2,
    });
    insertMessage(sql, { id: "d", status: "processing" });
    insertMessage(sql, { id: "e", status: "pending" });

    expect(repository.listDailyTurnOutcomes()).toEqual([
      { dayIndex: DAY, turns: 2, failedTurns: 1, failedCostUsd: 0.5 },
      { dayIndex: DAY + 1, turns: 1, failedTurns: 1, failedCostUsd: 2 },
    ]);
  });

  it("lists failed turns oldest first, with their reason and cost", () => {
    const { sql, repository } = messagesWithStorage();
    insertMessage(sql, {
      id: "late",
      status: "failed",
      completedAt: 300,
      error: "\n  Rate limited (429)\nretry after 30s",
      costUsd: 0.25,
    });
    insertMessage(sql, { id: "early", status: "failed", completedAt: 100, error: null });
    insertMessage(sql, { id: "ok", status: "completed", completedAt: 200 });

    expect(repository.listFailedTurns()).toEqual([
      { messageId: "early", failedAt: 100, reason: "Unknown error", costUsd: 0 },
      { messageId: "late", failedAt: 300, reason: "Rate limited (429)", costUsd: 0.25 },
    ]);
  });
});

describe("getTurnFailureReason", () => {
  it("keeps the first line that says something", () => {
    expect(getTurnFailureReason("  \n Sandbox stopped. \n trace")).toBe("Sandbox stopped.");
  });

  it("names errors with no text", () => {
    expect(getTurnFailureReason(null)).toBe("Unknown error");
    expect(getTurnFailureReason(" \n ")).toBe("Unknown error");
  });

  it("caps long lines so they can be grouped and shown", () => {
    const reason = getTurnFailureReason("x".repeat(500));
    expect(reason).toHaveLength(200);
    expect(reason.endsWith("…")).toBe(true);
  });
});
