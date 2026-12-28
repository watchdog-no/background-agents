import { describe, expect, it, vi } from "vitest";
import type { Logger } from "../logger";
import type { StoppedSandbox } from "../sandbox/provider";
import { SessionInternalPaths } from "./contracts";
import type { SessionRuntimeClient } from "./runtime-client";
import {
  MISSING_SESSION_MIN_AGE_MS,
  SessionSandboxExpiryClient,
  StoppedSandboxSweep,
  type SandboxExpiryReply,
} from "./stopped-sandbox-sweep";

const HOUR_MS = 60 * 60 * 1000;
const NOW = 500_000 * HOUR_MS;

function stopped(id: string, lastStartedAtMs: number | null = 0): StoppedSandbox {
  return { providerObjectId: id, sessionId: `session-${id}`, lastStartedAtMs };
}

function fixture(
  sandboxes: StoppedSandbox[] | Error,
  replies: Record<string, SandboxExpiryReply | Error> = {},
  limit?: number
) {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const inventory = {
    listStopped: vi.fn(async () => {
      if (sandboxes instanceof Error) throw sandboxes;
      return sandboxes;
    }),
    delete: vi.fn(async (_id: string) => {}),
  };
  const client = {
    expireSandbox: vi.fn(async (_sessionId: string, id: string): Promise<SandboxExpiryReply> => {
      const reply = replies[id] ?? "retained";
      if (reply instanceof Error) throw reply;
      return reply;
    }),
  };
  const sweep = new StoppedSandboxSweep(inventory, client, log as unknown as Logger, limit);
  const deleted = () => inventory.delete.mock.calls.map(([id]) => id);
  return { sweep, log, inventory, client, deleted };
}

describe("StoppedSandboxSweep", () => {
  it("deletes only what the session let go of or never claimed", async () => {
    const f = fixture(
      ["expired", "unreferenced", "orphan", "kept", "busy"].map((id) => stopped(id)),
      {
        expired: "expired",
        unreferenced: "unreferenced",
        orphan: "missing",
        kept: "retained",
        busy: "in_use",
      }
    );

    const result = await f.sweep.run(NOW);

    expect(f.client.expireSandbox).toHaveBeenCalledWith("session-expired", "expired");
    expect(f.deleted()).toEqual(["expired", "unreferenced", "orphan"]);
    expect(result).toEqual({
      stopped: 5,
      examined: 5,
      expired: 1,
      unreferenced: 1,
      missing: 1,
      retained: 1,
      inUse: 1,
      tooRecent: 0,
      errored: 0,
    });
  });

  it("spares a sandbox without a session until it is old enough to be sure", async () => {
    const f = fixture(
      [
        stopped("young", NOW - MISSING_SESSION_MIN_AGE_MS + 1),
        stopped("unknown-age", null),
        stopped("old", NOW - MISSING_SESSION_MIN_AGE_MS),
      ],
      { young: "missing", "unknown-age": "missing", old: "missing" }
    );

    const result = await f.sweep.run(NOW);

    expect(f.deleted()).toEqual(["old"]);
    expect(result).toMatchObject({ missing: 1, tooRecent: 2 });
  });

  it("keeps a sandbox whose session could not answer, and handles the rest", async () => {
    const f = fixture([stopped("broken"), stopped("fine")], {
      broken: new Error("unreachable"),
      fine: "expired",
    });

    const result = await f.sweep.run(NOW);

    expect(f.deleted()).toEqual(["fine"]);
    expect(result).toMatchObject({ expired: 1, errored: 1 });
    expect(f.log.warn).toHaveBeenCalledWith(
      "Stopped sandbox could not be swept",
      expect.objectContaining({ session_id: "session-broken", provider_object_id: "broken" })
    );
    expect(f.log.error).not.toHaveBeenCalled();
  });

  it("retries a failed deletion on the next run, when the session no longer references it", async () => {
    const replies: Record<string, SandboxExpiryReply> = { a: "expired" };
    const f = fixture([stopped("a")], replies);
    f.inventory.delete.mockRejectedValueOnce(new Error("throttled"));

    expect(await f.sweep.run(NOW)).toMatchObject({ expired: 0, errored: 1 });
    replies.a = "unreferenced";
    expect(await f.sweep.run(NOW + HOUR_MS)).toMatchObject({ unreferenced: 1, errored: 0 });

    expect(f.deleted()).toEqual(["a", "a"]);
  });

  it("raises an error when every deletion fails, however many sandboxes are retained", async () => {
    const f = fixture([stopped("due"), stopped("kept")], { due: "expired" });
    f.inventory.delete.mockRejectedValue(new Error("UnauthorizedOperation"));

    expect(await f.sweep.run(NOW)).toMatchObject({ retained: 1, errored: 1 });

    expect(f.log.error).toHaveBeenCalledWith(
      "Stopped sandbox sweep made no progress",
      expect.objectContaining({ event: "scheduler.stopped_sandbox_sweep_stalled" })
    );
  });

  it.each([{ sandboxes: [] }, { sandboxes: [stopped("kept")] }])(
    "stays quiet when there is nothing to delete among $sandboxes.length",
    async ({ sandboxes }) => {
      const f = fixture(sandboxes);

      await f.sweep.run(NOW);

      expect(f.log.error).not.toHaveBeenCalled();
    }
  );

  it("touches nothing when the provider cannot list", async () => {
    const f = fixture(new Error("throttled"));

    expect(await f.sweep.run(NOW)).toMatchObject({ stopped: 0, examined: 0 });

    expect(f.client.expireSandbox).not.toHaveBeenCalled();
    expect(f.log.error).toHaveBeenCalledWith(
      "Stopped sandbox sweep could not list sandboxes",
      expect.objectContaining({ error: "throttled" })
    );
  });

  it("covers a fleet larger than its batch over consecutive runs", async () => {
    const ids = Array.from({ length: 7 }, (_, index) => `sandbox-${index}`);
    const f = fixture(
      ids.map((id) => stopped(id)),
      {},
      3
    );

    for (let run = 0; run < 3; run += 1) {
      // The provider promises no order.
      f.inventory.listStopped.mockResolvedValueOnce(
        [...ids.slice(run), ...ids.slice(0, run)].map((id) => stopped(id))
      );
      const result = await f.sweep.run(NOW + run * HOUR_MS);
      expect(result).toMatchObject({ stopped: 7, examined: 3 });
    }

    const seen = new Set(f.client.expireSandbox.mock.calls.map(([, id]) => id));
    expect([...seen].sort()).toEqual(ids);
  });

  it("limits how many sandboxes it handles at once", async () => {
    const ids = Array.from({ length: 25 }, (_, index) => `sandbox-${index}`);
    const f = fixture(ids.map((id) => stopped(id)));
    let active = 0;
    let peak = 0;
    f.client.expireSandbox.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 0));
      active -= 1;
      return "retained";
    });

    expect(await f.sweep.run(NOW)).toMatchObject({ retained: 25 });
    expect(peak).toBe(10);
  });
});

describe("SessionSandboxExpiryClient", () => {
  function clientFor(response: Response) {
    const fetch = vi.fn<SessionRuntimeClient["fetch"]>(async () => response);
    return { fetch, client: new SessionSandboxExpiryClient({ fetch }) };
  }

  it("names the sandbox to the session that owns it", async () => {
    const { client, fetch } = clientFor(Response.json({ outcome: "expired" }));

    await expect(client.expireSandbox("session-1", "i-1")).resolves.toBe("expired");

    expect(fetch).toHaveBeenCalledWith(
      "session-1",
      SessionInternalPaths.expireSandbox,
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ providerObjectId: "i-1" }),
        signal: expect.any(AbortSignal),
      })
    );
  });

  it("reports only a 404 as a missing session", async () => {
    await expect(
      clientFor(new Response(null, { status: 404 })).client.expireSandbox("s", "i-1")
    ).resolves.toBe("missing");
    await expect(
      clientFor(new Response(null, { status: 500 })).client.expireSandbox("s", "i-1")
    ).rejects.toThrow("status 500");
  });

  it("rejects an answer it does not know", async () => {
    await expect(
      clientFor(Response.json({ outcome: "archived" })).client.expireSandbox("s", "i-1")
    ).rejects.toThrow("unrecognized outcome");
  });
});
