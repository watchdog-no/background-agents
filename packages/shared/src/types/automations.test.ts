import { describe, expect, it } from "vitest";
import {
  automationInvocationStatusSchema,
  validateAutomationTargetCounts,
  createAutomationRequestSchema,
  listAutomationsResponseSchema,
  DEFAULT_AUTOMATION_MAX_CONCURRENT_RUNS,
  MAX_AUTOMATION_CONCURRENT_RUNS,
  MAX_AUTOMATION_COMMIT_STATUS_CONTEXT_LENGTH,
  MAX_AUTOMATION_RETRIES,
  MAX_AUTOMATION_SANDBOX_TIMEOUT_MS,
  MIN_AUTOMATION_SANDBOX_TIMEOUT_MS,
  updateAutomationRequestSchema,
} from "./automations";
import { DEFAULT_FINAL_SNAPSHOT_BUFFER_MS } from "./integrations";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const USER_ID = "11111111111111111111111111111111";

const automation = {
  id: "auto-1",
  name: "Daily sync",
  instructions: "Run the sync",
  triggerType: "schedule",
  scheduleCron: "0 9 * * *",
  scheduleOnceAt: null,
  scheduleTz: "UTC",
  model: "anthropic/claude-sonnet-4-6",
  harness: "opencode",
  reasoningEffort: null,
  enabled: true,
  nextRunAt: 123,
  consecutiveFailures: 0,
  maxRetries: 0,
  maxConcurrentRuns: 1,
  cancelInProgress: false,
  commitStatusContext: null,
  createdBy: "user-1",
  userId: USER_ID,
  ownerTeamId: null,
  capabilities: { canRead: true, canManage: true, canTrigger: true },
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  eventType: null,
  triggerConfig: { conditions: [] },
  repositories: [{ repoOwner: "acme", repoName: "web", repoId: 1, baseBranch: "main" }],
  environmentIds: [],
  providerSelections: {},
  recentExecutions: [],
};

describe("listAutomationsResponseSchema", () => {
  it("retains team ownership and server capabilities", () => {
    const capabilities = { canRead: true, canManage: false, canTrigger: true };
    const result = listAutomationsResponseSchema.parse({
      automations: [{ ...automation, ownerTeamId: "team_a", capabilities }],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]).toMatchObject({ ownerTeamId: "team_a", capabilities });
  });

  it("reads an automation from a control plane that predates launch retries as allowing none", () => {
    const { maxRetries: _maxRetries, ...legacy } = automation;
    const result = listAutomationsResponseSchema.parse({
      automations: [legacy],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]!.maxRetries).toBe(0);
  });

  it("reads an automation from a control plane that predates concurrency bounds as serialized", () => {
    const { maxConcurrentRuns: _maxConcurrentRuns, ...legacy } = automation;
    const result = listAutomationsResponseSchema.parse({
      automations: [legacy],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]!.maxConcurrentRuns).toBe(DEFAULT_AUTOMATION_MAX_CONCURRENT_RUNS);
  });

  it("reads an automation from a control plane that predates cancel in progress as off", () => {
    const { cancelInProgress: _cancelInProgress, ...legacy } = automation;
    const result = listAutomationsResponseSchema.parse({
      automations: [legacy],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]!.cancelInProgress).toBe(false);
  });

  it("reads an automation from a control plane that predates commit statuses as posting none", () => {
    const { commitStatusContext: _commitStatusContext, ...legacy } = automation;
    const result = listAutomationsResponseSchema.parse({
      automations: [legacy],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]!.commitStatusContext).toBeNull();
  });

  it.each([createAutomationRequestSchema, updateAutomationRequestSchema])(
    "trims commitStatusContext and bounds it to MAX_AUTOMATION_COMMIT_STATUS_CONTEXT_LENGTH",
    (schema) => {
      const parse = (commitStatusContext: unknown) =>
        schema.safeParse({ name: "Review", instructions: "Run", commitStatusContext });
      expect(parse(" open-inspect ").data?.commitStatusContext).toBe("open-inspect");
      expect(parse(null).success).toBe(true);
      expect(parse("x".repeat(MAX_AUTOMATION_COMMIT_STATUS_CONTEXT_LENGTH)).success).toBe(true);
      expect(parse("x".repeat(MAX_AUTOMATION_COMMIT_STATUS_CONTEXT_LENGTH + 1)).success).toBe(
        false
      );
      expect(parse("   ").success).toBe(false);
    }
  );

  it("reads an automation from a control plane that predates one-shot schedules", () => {
    const { scheduleOnceAt: _scheduleOnceAt, ...legacy } = automation;
    const result = listAutomationsResponseSchema.parse({
      automations: [legacy],
      hasMore: false,
      nextCursor: null,
    });
    expect(result.automations[0]!.scheduleOnceAt).toBeNull();
  });

  it.each([null, Date.parse("2027-01-01T09:00:00Z")])(
    "preserves an explicit scheduleOnceAt=%s",
    (scheduleOnceAt) => {
      const result = listAutomationsResponseSchema.parse({
        automations: [{ ...automation, scheduleOnceAt }],
        hasMore: false,
        nextCursor: null,
      });
      expect(result.automations[0]!.scheduleOnceAt).toBe(scheduleOnceAt);
    }
  );

  it("accepts a valid cursor page", () => {
    expect(
      listAutomationsResponseSchema.parse({
        automations: [automation],
        hasMore: true,
        nextCursor: "123:auto-1",
      })
    ).toMatchObject({ hasMore: true, nextCursor: "123:auto-1" });
  });

  it("rejects contradictory pagination", () => {
    expect(
      listAutomationsResponseSchema.safeParse({
        automations: [automation],
        hasMore: true,
        nextCursor: null,
      }).success
    ).toBe(false);
  });

  it("rejects malformed automation records", () => {
    expect(
      listAutomationsResponseSchema.safeParse({
        automations: [
          {
            ...automation,
            enabled: "yes",
          },
        ],
        hasMore: false,
        nextCursor: null,
      }).success
    ).toBe(false);
  });

  it("requires viewer capabilities and explicit team ownership on every item", () => {
    const { capabilities: _capabilities, ...withoutCapabilities } = automation;
    const { ownerTeamId: _ownerTeamId, ...withoutOwner } = automation;
    for (const item of [withoutCapabilities, withoutOwner]) {
      expect(
        listAutomationsResponseSchema.safeParse({
          automations: [item],
          hasMore: false,
          nextCursor: null,
        }).success
      ).toBe(false);
    }
  });

  it("requires a canonical owner ID when ownership is present", () => {
    const response = (userId: string | null) => ({
      automations: [{ ...automation, userId }],
      hasMore: false as const,
      nextCursor: null,
    });

    expect(listAutomationsResponseSchema.safeParse(response(null)).success).toBe(true);
    expect(listAutomationsResponseSchema.safeParse(response("user-1")).success).toBe(false);
  });

  it("validates recent execution summaries", () => {
    const result = listAutomationsResponseSchema.parse({
      automations: [
        {
          ...automation,
          recentExecutions: [{ id: "inv-1", status: "partial_failed", createdAt: 123 }],
        },
      ],
      hasMore: false,
      nextCursor: null,
    });

    expect(result.automations[0].recentExecutions).toEqual([
      { id: "inv-1", status: "partial_failed", createdAt: 123 },
    ]);
  });

  it("rejects malformed trigger-condition records", () => {
    expect(
      listAutomationsResponseSchema.safeParse({
        automations: [
          {
            ...automation,
            triggerConfig: {
              conditions: [{ type: "branch", operator: "invalid", value: ["main"] }],
            },
          },
        ],
        hasMore: false,
        nextCursor: null,
      }).success
    ).toBe(false);
  });
});

describe("automation sandbox timeout override", () => {
  const create = (sandboxTimeoutMs: unknown) =>
    createAutomationRequestSchema.safeParse({
      name: "Long job",
      instructions: "Run it",
      sandboxTimeoutMs,
    });

  it("admits the bounds, null, and omission on create and update", () => {
    expect(create(MIN_AUTOMATION_SANDBOX_TIMEOUT_MS).success).toBe(true);
    expect(create(MAX_AUTOMATION_SANDBOX_TIMEOUT_MS).success).toBe(true);
    expect(create(null).success).toBe(true);
    expect(create(undefined).success).toBe(true);
    expect(updateAutomationRequestSchema.safeParse({ sandboxTimeoutMs: null }).success).toBe(true);
    expect(updateAutomationRequestSchema.safeParse({ sandboxTimeoutMs: 3_600_000 }).success).toBe(
      true
    );
  });

  it("refuses values outside the bounds or off the whole-second grid", () => {
    expect(create(MIN_AUTOMATION_SANDBOX_TIMEOUT_MS - 1000).success).toBe(false);
    expect(create(MAX_AUTOMATION_SANDBOX_TIMEOUT_MS + 1000).success).toBe(false);
    expect(create(MIN_AUTOMATION_SANDBOX_TIMEOUT_MS + 1).success).toBe(false);
    expect(create("3600000").success).toBe(false);
  });

  it("stays above the default final-snapshot buffer", () => {
    expect(MIN_AUTOMATION_SANDBOX_TIMEOUT_MS).toBeGreaterThan(DEFAULT_FINAL_SNAPSHOT_BUFFER_MS);
  });

  it("reads a response without the field as inheriting", () => {
    const { sandboxTimeoutMs: _omitted, ...rest } = { ...automation, sandboxTimeoutMs: null };
    const parsed = listAutomationsResponseSchema.parse({
      automations: [rest],
      hasMore: false,
      nextCursor: null,
    });
    expect(parsed.automations[0].sandboxTimeoutMs).toBeNull();
  });
});

describe("automation grant-denial statuses", () => {
  it("adds unauthorized without changing the existing invocation statuses", () => {
    expect(automationInvocationStatusSchema.options).toEqual([
      "starting",
      "running",
      "retrying",
      "completed",
      "failed",
      "partial_failed",
      "skipped",
      "unauthorized",
    ]);
  });

  it("accepts unauthorized invocation status in recent execution summaries", () => {
    const recentExecutions = [{ id: "inv-denied", status: "unauthorized", createdAt: 123 }];
    const response = listAutomationsResponseSchema.parse({
      automations: [{ ...automation, recentExecutions }],
      hasMore: false,
      nextCursor: null,
    });

    expect(automationInvocationStatusSchema.parse("unauthorized")).toBe("unauthorized");
    expect(response.automations[0].recentExecutions).toEqual(recentExecutions);
  });
});

describe("automation team input", () => {
  it.each(["team_a", null])("accepts teamId=%s on create", (teamId) => {
    expect(
      createAutomationRequestSchema.parse({
        name: "Daily sync",
        instructions: "Sync",
        teamId,
      })
    ).toHaveProperty("teamId", teamId);
  });
});

describe("automation provider selection contracts", () => {
  it("accepts complete create selections and returns selections in responses", () => {
    expect(
      createAutomationRequestSchema.safeParse({
        name: "Daily sync",
        instructions: "Run the sync",
        providerSelections: {
          openai: { mode: "provider_account", accountId: ACCOUNT_ID },
          xai: { mode: "api_key" },
        },
      }).success
    ).toBe(true);
    expect(
      listAutomationsResponseSchema.safeParse({
        automations: [automation],
        hasMore: false,
        nextCursor: null,
      }).success
    ).toBe(true);
  });

  it("distinguishes omitted patch selections from an explicit clear", () => {
    expect(updateAutomationRequestSchema.parse({ name: "Renamed" })).not.toHaveProperty(
      "providerSelections"
    );
    expect(updateAutomationRequestSchema.parse({ providerSelections: {} })).toEqual({
      providerSelections: {},
    });
  });

  it("rejects unknown providers in create, update, and response records", () => {
    const providerSelections = { gemini: { mode: "api_key" } };
    expect(
      createAutomationRequestSchema.safeParse({
        name: "Daily sync",
        instructions: "Run the sync",
        providerSelections,
      }).success
    ).toBe(false);
    expect(updateAutomationRequestSchema.safeParse({ providerSelections }).success).toBe(false);
    expect(
      listAutomationsResponseSchema.safeParse({
        automations: [{ ...automation, providerSelections }],
        hasMore: false,
        nextCursor: null,
      }).success
    ).toBe(false);
  });
});

describe("automation request boundary contracts", () => {
  it.each([createAutomationRequestSchema, updateAutomationRequestSchema])(
    "accepts canonical, unique environment ids",
    (schema) => {
      expect(
        schema.safeParse({
          name: "Daily sync",
          instructions: "Run",
          environmentIds: ["env_a", "env_B-2"],
        }).success
      ).toBe(true);
    }
  );

  it.each([createAutomationRequestSchema, updateAutomationRequestSchema])(
    "rejects malformed or duplicate environment ids",
    (schema) => {
      expect(
        schema.safeParse({
          name: "Daily sync",
          instructions: "Run",
          environmentIds: ["not-an-environment"],
        }).success
      ).toBe(false);
      expect(
        schema.safeParse({
          name: "Daily sync",
          instructions: "Run",
          environmentIds: ["env_a", "env_a"],
        }).success
      ).toBe(false);
    }
  );

  it.each([createAutomationRequestSchema, updateAutomationRequestSchema])(
    "bounds maxRetries to whole numbers up to MAX_AUTOMATION_RETRIES",
    (schema) => {
      const parse = (maxRetries: unknown) =>
        schema.safeParse({ name: "Daily sync", instructions: "Run", maxRetries });
      expect(parse(0).success).toBe(true);
      expect(parse(MAX_AUTOMATION_RETRIES).success).toBe(true);
      expect(parse(MAX_AUTOMATION_RETRIES + 1).success).toBe(false);
      expect(parse(-1).success).toBe(false);
      expect(parse(1.5).success).toBe(false);
    }
  );

  it.each([createAutomationRequestSchema, updateAutomationRequestSchema])(
    "bounds maxConcurrentRuns to whole numbers from 1 to MAX_AUTOMATION_CONCURRENT_RUNS",
    (schema) => {
      const parse = (maxConcurrentRuns: unknown) =>
        schema.safeParse({ name: "Daily sync", instructions: "Run", maxConcurrentRuns });
      expect(parse(1).success).toBe(true);
      expect(parse(MAX_AUTOMATION_CONCURRENT_RUNS).success).toBe(true);
      expect(parse(MAX_AUTOMATION_CONCURRENT_RUNS + 1).success).toBe(false);
      expect(parse(0).success).toBe(false);
      expect(parse(2.5).success).toBe(false);
    }
  );

  it("accepts null to clear trigger config on update", () => {
    expect(updateAutomationRequestSchema.parse({ triggerConfig: null })).toEqual({
      triggerConfig: null,
    });
  });

  it("requires a non-empty Sentry client secret when provided", () => {
    expect(
      createAutomationRequestSchema.safeParse({
        name: "Sentry",
        instructions: "Investigate",
        sentryClientSecret: "  ",
      }).success
    ).toBe(false);
    expect(
      createAutomationRequestSchema.parse({
        name: "Sentry",
        instructions: "Investigate",
        sentryClientSecret: " secret ",
      }).sentryClientSecret
    ).toBe(" secret ");
  });
});

describe("validateAutomationTargetCounts", () => {
  it("allows one or more repositories and no environments for GitHub events", () => {
    expect(validateAutomationTargetCounts("github_event", 0, 0)).toBe(
      "GitHub event triggers require at least one repository"
    );
    expect(validateAutomationTargetCounts("github_event", 1, 1)).toBe(
      "Repository-scoped triggers cannot target environments"
    );
    expect(validateAutomationTargetCounts("github_event", 1, 0)).toBeNull();
    expect(validateAutomationTargetCounts("github_event", 2, 0)).toBeNull();
    expect(validateAutomationTargetCounts("github_event", 10, 0)).toBeNull();
    expect(validateAutomationTargetCounts("github_event", 11, 0)).toBe("At most 10 repositories");
  });

  it("keeps linear_event bound to exactly one repository", () => {
    expect(validateAutomationTargetCounts("linear_event", 0, 0)).toBe(
      "Repository-scoped triggers require exactly one repository"
    );
    expect(validateAutomationTargetCounts("linear_event", 1, 1)).toBe(
      "Repository-scoped triggers cannot target environments"
    );
    expect(validateAutomationTargetCounts("linear_event", 2, 0)).toBe(
      "Multi-repository selections require a schedule or GitHub event trigger"
    );
    expect(validateAutomationTargetCounts("linear_event", 1, 0)).toBeNull();
  });

  it("allows fan-out across repositories and environments only for schedules", () => {
    expect(validateAutomationTargetCounts("webhook", 2, 0)).toBe(
      "Multi-repository selections require a schedule or GitHub event trigger"
    );
    expect(validateAutomationTargetCounts("webhook", 1, 1)).toBe(
      "Multi-target selections require a schedule trigger"
    );
    expect(validateAutomationTargetCounts("schedule", 2, 1)).toBeNull();
  });

  it("enforces the combined target cap", () => {
    expect(validateAutomationTargetCounts("schedule", 10, 1)).toBe(
      "At most 10 repositories and environments combined"
    );
  });
});
