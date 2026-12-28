import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:test";
import type { SessionDO } from "../../src/cloudflare/durable-object";
import { createLogger } from "../../src/logger";
import {
  Ec2ApiError,
  type Ec2InstanceState,
  type Ec2SandboxApi,
  type Ec2TaggedInstance,
} from "../../src/sandbox/ec2-api";
import { DEFAULT_SANDBOX_RETENTION_CONFIG } from "../../src/sandbox/lifecycle/retention";
import {
  EC2_DEPLOYMENT_TAG,
  EC2_SESSION_TAG,
  Ec2SandboxProvider,
} from "../../src/sandbox/providers/ec2-provider";
import { Ec2StoppedSandboxInventory } from "../../src/sandbox/providers/ec2-stopped-sandboxes";
import { StoppedSandboxSweep } from "../../src/session/stopped-sandbox-sweep";
import { cleanD1Tables } from "./cleanup";
import { initNamedSession, initSession, queryDO, seedMessage, seedSandboxAuth } from "./helpers";
import { runInSessionDO } from "./session-do-access";
import { realLifecycleHarness } from "./sandbox-lifecycle-harness";

const { retentionMs, unattendedRetentionMs } = DEFAULT_SANDBOX_RETENTION_CONFIG;
const SANDBOX_ID = "expiry-sandbox";
const INSTANCE_ID = "i-original";
const DEPLOYMENT = "expiry-test";
const NOW = 2_000_000_000_000;

beforeEach(cleanD1Tables);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanD1Tables();
});

/** EC2 as the provider and the inventory see it: instances with a state and tags. */
function fakeEc2() {
  const instances = new Map<string, Ec2TaggedInstance>();
  const setState = (id: string, state: Ec2InstanceState) => {
    const instance = instances.get(id);
    if (instance) instances.set(id, { ...instance, state });
  };
  const api = {
    launchInstance: vi.fn<Ec2SandboxApi["launchInstance"]>(async (request) => {
      const instance: Ec2TaggedInstance = {
        instanceId: `i-launched-${instances.size}`,
        state: "running",
        launchTimeMs: NOW,
        tags: request.tags,
      };
      instances.set(instance.instanceId, instance);
      return instance;
    }),
    describeInstance: vi.fn<Ec2SandboxApi["describeInstance"]>(
      async (id) => instances.get(id) ?? null
    ),
    listStoppedInstances: vi.fn<Ec2SandboxApi["listStoppedInstances"]>(async (tag) =>
      [...instances.values()].filter(
        (instance) => instance.state === "stopped" && instance.tags[tag.key] === tag.value
      )
    ),
    startInstance: vi.fn<Ec2SandboxApi["startInstance"]>(async (id) => setState(id, "running")),
    stopInstance: vi.fn<Ec2SandboxApi["stopInstance"]>(async (id) => setState(id, "stopped")),
    terminateInstance: vi.fn<Ec2SandboxApi["terminateInstance"]>(async (id) =>
      setState(id, "terminated")
    ),
  } satisfies Ec2SandboxApi;
  return { api, instances };
}

/** A session whose EC2 instance the lifecycle has just saved and stopped, at NOW. */
async function savedSession(
  test: (context: {
    ec2: ReturnType<typeof fakeEc2>;
    harness: ReturnType<typeof realLifecycleHarness>;
    restart: () => ReturnType<typeof realLifecycleHarness>;
    sql: SqlStorage;
    sweep: (
      session?: ReturnType<typeof realLifecycleHarness>
    ) => ReturnType<StoppedSandboxSweep["run"]>;
    at: (ms: number) => void;
  }) => Promise<void>,
  options: { queuedMessage?: boolean } = {}
) {
  const { stub } = await initNamedSession(`expiry-${crypto.randomUUID()}`, {
    spawnSource: "user",
  });
  await seedSandboxAuth(stub, { authToken: "expiry-token", sandboxId: SANDBOX_ID });
  if (options.queuedMessage) {
    const [author] = await queryDO<{ id: string }>(stub, "SELECT id FROM participants LIMIT 1");
    await seedMessage(stub, {
      id: "queued",
      authorId: author.id,
      content: "Continue",
      source: "web",
      status: "pending",
      createdAt: NOW,
    });
  }
  await runInSessionDO(stub, async (instance: SessionDO, durableState) => {
    let now = NOW;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { sql } = durableState.storage;
    sql.exec("UPDATE session SET updated_at = ?", NOW);
    sql.exec(
      "UPDATE sandbox SET modal_object_id = ?, created_at = ?, last_heartbeat = ?, last_activity = ?",
      INSTANCE_ID,
      NOW - 60_000,
      NOW,
      NOW
    );
    const ec2 = fakeEc2();
    ec2.instances.set(INSTANCE_ID, {
      instanceId: INSTANCE_ID,
      state: "running",
      launchTimeMs: NOW - 60_000,
      tags: { [EC2_DEPLOYMENT_TAG]: DEPLOYMENT, [EC2_SESSION_TAG]: "session" },
    });
    const provider = new Ec2SandboxProvider(
      ec2.api,
      { put: async () => undefined, consume: async () => null },
      {
        scmProvider: "github",
        imageId: "ami-1",
        instanceType: "m7i.large",
        subnetId: "subnet-1",
        securityGroupId: "sg-1",
        instanceProfileArn: "profile",
        deploymentName: DEPLOYMENT,
      }
    );
    const restart = () => realLifecycleHarness(instance, durableState, provider);
    const harness = restart();
    await harness.manager.terminateFailedSandbox("saving for the test");
    // An emergency save waits for the user; an idle stop, the ordinary case, does not.
    await harness.manager.recoverShutdown("restore_saved");
    expect(harness.manager.shutdownSnapshot()).toMatchObject({ phase: "saved" });
    expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("stopped");

    await test({
      ec2,
      harness,
      restart,
      sql,
      sweep: (session = harness) =>
        new StoppedSandboxSweep(
          new Ec2StoppedSandboxInventory(ec2.api, DEPLOYMENT),
          { expireSandbox: async (_session, id) => session.manager.expireStoppedSandbox(id) },
          createLogger("expiry-test", {}, "error")
        ).run(now),
      at: (ms) => {
        now = ms;
      },
    });
  });
}

function warnings(sql: SqlStorage): string[] {
  return sql
    .exec("SELECT data FROM events WHERE type = 'warning'")
    .toArray()
    .map((row) => (JSON.parse(row.data as string) as { message: string }).message);
}

describe("stopped sandbox expiry", () => {
  it("keeps the instance until its retention ends, then deletes it and starts the next prompt fresh", async () => {
    await savedSession(async ({ ec2, harness, sql, sweep, at }) => {
      at(NOW + retentionMs - 1);
      expect(await sweep()).toMatchObject({ retained: 1, expired: 0 });
      expect(ec2.api.terminateInstance).not.toHaveBeenCalled();

      at(NOW + retentionMs);
      expect(await sweep()).toMatchObject({ retained: 0, expired: 1 });
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("terminated");
      expect(harness.sandbox.getSandbox()).toMatchObject({
        status: "stopped",
        modal_object_id: null,
      });
      expect(warnings(sql)).toEqual([]);

      await harness.manager.spawnSandbox();
      expect(ec2.api.startInstance).not.toHaveBeenCalled();
      expect(ec2.api.launchInstance).toHaveBeenCalledOnce();
      expect(warnings(sql)).toEqual([
        expect.stringContaining("Uncommitted changes and earlier conversation context"),
      ]);
    });
  });

  it("resumes the kept instance, and counts its retention from the next stop", async () => {
    await savedSession(async ({ ec2, harness, sweep, at }) => {
      at(NOW + retentionMs - 1);
      await harness.manager.spawnSandbox();
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("running");
      expect(ec2.api.launchInstance).not.toHaveBeenCalled();

      at(NOW + retentionMs);
      expect(await sweep()).toMatchObject({ stopped: 0 });
      expect(ec2.api.terminateInstance).not.toHaveBeenCalled();
    });
  });

  it("gives a session archived days after it stopped the unattended retention from then", async () => {
    await savedSession(async ({ sql, sweep, at }) => {
      const archivedAt = NOW + 3 * unattendedRetentionMs;
      sql.exec("UPDATE session SET status = 'archived', updated_at = ?", archivedAt);
      at(archivedAt + unattendedRetentionMs - 1);
      expect(await sweep()).toMatchObject({ retained: 1 });
      at(archivedAt + unattendedRetentionMs);
      expect(await sweep()).toMatchObject({ expired: 1 });
    });
  });

  it("lets a prompt that arrives first keep its sandbox while the instance is still starting", async () => {
    await savedSession(async ({ ec2, harness, sweep, at }) => {
      at(NOW + retentionMs);
      let started!: () => void;
      ec2.api.startInstance.mockImplementation(
        () => new Promise<void>((resolve) => (started = resolve))
      );
      const resuming = harness.manager.spawnSandbox();
      await vi.waitFor(() => expect(ec2.api.startInstance).toHaveBeenCalledOnce());

      // EC2 still lists the instance as stopped, and retention has ended.
      expect(await sweep()).toMatchObject({ stopped: 1, inUse: 1, expired: 0 });

      started();
      await resuming;
      expect(ec2.api.terminateInstance).not.toHaveBeenCalled();
      expect(harness.sandbox.getSandbox()).toMatchObject({
        status: "connecting",
        modal_object_id: INSTANCE_ID,
      });
    });
  });

  it("starts a prompt that arrives during the deletion fresh, without waiting for it", async () => {
    await savedSession(async ({ ec2, harness, sweep, at }) => {
      at(NOW + retentionMs);
      let terminated!: () => void;
      ec2.api.terminateInstance.mockImplementation(
        () => new Promise<void>((resolve) => (terminated = resolve))
      );
      const sweeping = sweep();
      await vi.waitFor(() => expect(ec2.api.terminateInstance).toHaveBeenCalledOnce());

      await harness.manager.spawnSandbox();

      expect(ec2.api.startInstance).not.toHaveBeenCalled();
      expect(ec2.api.launchInstance).toHaveBeenCalledOnce();
      expect(harness.manager.shutdownSnapshot()).toMatchObject({ phase: "running" });
      terminated();
      expect(await sweeping).toMatchObject({ expired: 1 });
    });
  });

  it("keeps the sandbox of a session with a queued prompt", async () => {
    await savedSession(
      async ({ ec2, sweep, at }) => {
        at(NOW + retentionMs);
        expect(await sweep()).toMatchObject({ inUse: 1 });
        expect(ec2.api.terminateInstance).not.toHaveBeenCalled();
      },
      { queuedMessage: true }
    );
  });

  it("retries a refused termination without holding up the session in between", async () => {
    await savedSession(async ({ ec2, restart, sweep, at }) => {
      at(NOW + retentionMs);
      ec2.api.terminateInstance.mockRejectedValueOnce(
        new Ec2ApiError("throttled", "RequestLimitExceeded", true)
      );
      expect(await sweep()).toMatchObject({ expired: 0, errored: 1 });
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("stopped");

      // A restart in between changes nothing: the session has already let go.
      expect(restart().shutdown.startupDecision()).toEqual({ kind: "normal" });

      expect(await sweep()).toMatchObject({ unreferenced: 1, errored: 0 });
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("terminated");
    });
  });

  it("deletes a stopped instance its session has replaced, and leaves the current one", async () => {
    await savedSession(async ({ ec2, sweep }) => {
      ec2.instances.set("i-replaced", {
        ...ec2.instances.get(INSTANCE_ID)!,
        instanceId: "i-replaced",
      });

      expect(await sweep()).toMatchObject({ stopped: 2, unreferenced: 1, retained: 1 });

      expect(ec2.instances.get("i-replaced")?.state).toBe("terminated");
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("stopped");
    });
  });

  it("deletes the instance and warns when a failed resume came before the expiry", async () => {
    await savedSession(async ({ ec2, harness, sql, sweep, at }) => {
      ec2.api.startInstance.mockRejectedValueOnce(
        new Ec2ApiError("no capacity", "InsufficientInstanceCapacity", true)
      );
      await harness.manager.spawnSandbox();
      expect(harness.sandbox.getSandbox()?.last_heartbeat).toBeNull();

      at(NOW + retentionMs);
      expect(await sweep()).toMatchObject({ expired: 1 });
      await harness.manager.spawnSandbox();

      expect(ec2.api.launchInstance).toHaveBeenCalledOnce();
      expect(warnings(sql)).toEqual([
        expect.stringContaining("Uncommitted changes and earlier conversation context"),
      ]);
    });
  });

  it("deletes an instance whose resume a restart interrupted before it started", async () => {
    await savedSession(async ({ ec2, harness, restart, sweep, at }) => {
      ec2.api.describeInstance.mockImplementationOnce(() => new Promise(() => {}));
      ec2.api.describeInstance.mockClear();
      void harness.manager.spawnSandbox();
      await vi.waitFor(() => expect(ec2.api.describeInstance).toHaveBeenCalled());

      const restarted = restart();
      at(NOW + retentionMs);
      expect(await sweep(restarted)).toMatchObject({ expired: 1 });
      expect(ec2.instances.get(INSTANCE_ID)?.state).toBe("terminated");
    });
  });
});

describe("POST /internal/expire-sandbox", () => {
  const post = (stub: DurableObjectStub, body: unknown) =>
    stub.fetch("http://internal/internal/expire-sandbox", {
      method: "POST",
      body: JSON.stringify(body),
    });

  it("disclaims a sandbox the session does not reference", async () => {
    const { stub } = await initSession();
    await seedSandboxAuth(stub, { authToken: "expiry-token", sandboxId: SANDBOX_ID });

    const response = await post(stub, { providerObjectId: "i-unknown" });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "unreferenced" });
  });

  it("answers 404 when there is no session", async () => {
    const stub = env.SESSION.get(env.SESSION.idFromName(`absent-${crypto.randomUUID()}`));

    expect((await post(stub, { providerObjectId: "i-orphan" })).status).toBe(404);
  });

  it("rejects a request that names no sandbox", async () => {
    const { stub } = await initSession();

    expect((await post(stub, {})).status).toBe(400);
  });
});
