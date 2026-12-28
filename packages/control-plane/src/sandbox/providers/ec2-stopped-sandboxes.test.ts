import { describe, expect, it, vi } from "vitest";
import {
  EC2_INSTANCE_NOT_FOUND_CODE,
  Ec2ApiError,
  type Ec2SandboxApi,
  type Ec2TaggedInstance,
} from "../ec2-api";
import { EC2_DEPLOYMENT_TAG, EC2_SESSION_TAG } from "./ec2-provider";
import { Ec2StoppedSandboxInventory } from "./ec2-stopped-sandboxes";

function instance(instanceId: string, tags: Record<string, string>): Ec2TaggedInstance {
  return { instanceId, state: "stopped", launchTimeMs: 1_000, tags };
}

function createInventory(overrides: Partial<Ec2SandboxApi>, deploymentName = "prod") {
  return new Ec2StoppedSandboxInventory(overrides as Ec2SandboxApi, deploymentName);
}

describe("Ec2StoppedSandboxInventory", () => {
  it("asks EC2 for this deployment's stopped instances", async () => {
    const listStoppedInstances = vi.fn(async () => [
      instance("i-1", { [EC2_DEPLOYMENT_TAG]: "prod", [EC2_SESSION_TAG]: "session-1" }),
    ]);

    await expect(createInventory({ listStoppedInstances }).listStopped()).resolves.toEqual([
      { providerObjectId: "i-1", sessionId: "session-1", lastStartedAtMs: 1_000 },
    ]);
    expect(listStoppedInstances).toHaveBeenCalledWith(
      { key: EC2_DEPLOYMENT_TAG, value: "prod" },
      undefined
    );
  });

  it("ignores instances only a wildcard matched and ones no session was launched for", async () => {
    const listStoppedInstances = vi.fn(async () => [
      instance("i-other", { [EC2_DEPLOYMENT_TAG]: "prod-eu", [EC2_SESSION_TAG]: "session-1" }),
      instance("i-manual", { [EC2_DEPLOYMENT_TAG]: "prod*" }),
    ]);

    await expect(createInventory({ listStoppedInstances }, "prod*").listStopped()).resolves.toEqual(
      []
    );
  });

  it("deletes by terminating, and accepts an instance that is already gone", async () => {
    const terminateInstance = vi.fn(async () => {
      throw new Ec2ApiError("gone", EC2_INSTANCE_NOT_FOUND_CODE, false);
    });

    await expect(createInventory({ terminateInstance }).delete("i-1")).resolves.toBeUndefined();
    expect(terminateInstance).toHaveBeenCalledWith("i-1", undefined);
  });

  it("reports a termination EC2 refused", async () => {
    const terminateInstance = vi.fn(async () => {
      throw new Ec2ApiError("denied", "UnauthorizedOperation", false);
    });

    await expect(createInventory({ terminateInstance }).delete("i-1")).rejects.toThrow("denied");
  });
});
