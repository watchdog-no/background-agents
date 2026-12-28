import { describe, expect, it } from "vitest";
import type { SessionStatus, SpawnSource } from "@open-inspect/shared/types/sessions";
import { retentionEndsAt } from "./retention";

const config = { retentionMs: 1_000, unattendedRetentionMs: 10 };
const STOPPED_AT = 50_000;

function endsAt(spawn_source: SpawnSource, status: SessionStatus, updated_at = 0): number {
  return retentionEndsAt({ spawn_source, status, updated_at }, STOPPED_AT, config);
}

describe("retentionEndsAt", () => {
  it.each(["user", "slack-bot", "linear-bot", "agent"] as const)(
    "keeps a %s session's sandbox for the regular retention",
    (source) => {
      expect(endsAt(source, "completed")).toBe(STOPPED_AT + config.retentionMs);
    }
  );

  it.each(["automation", "github-bot"] as const)(
    "keeps a %s session's sandbox for the unattended retention",
    (source) => {
      expect(endsAt(source, "completed")).toBe(STOPPED_AT + config.unattendedRetentionMs);
    }
  );

  it.each(["archived", "cancelled"] as const)(
    "gives a %s session the unattended retention, whoever started it",
    (status) => {
      expect(endsAt("user", status)).toBe(STOPPED_AT + config.unattendedRetentionMs);
    }
  );

  it("counts from the archive when the sandbox had stopped long before", () => {
    const archivedAt = STOPPED_AT + 500;
    expect(endsAt("user", "archived", archivedAt)).toBe(archivedAt + config.unattendedRetentionMs);
  });

  it("ignores later session changes while the session is open", () => {
    expect(endsAt("user", "completed", STOPPED_AT + 500)).toBe(STOPPED_AT + config.retentionMs);
  });
});
