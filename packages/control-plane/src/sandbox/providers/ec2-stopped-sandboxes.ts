import type { Ec2SandboxApi } from "../ec2-api";
import type { StoppedSandbox, StoppedSandboxInventory } from "../provider";
import { EC2_DEPLOYMENT_TAG, EC2_SESSION_TAG, terminateEc2Instance } from "./ec2-provider";

/** The deployment's stopped instances. Terminating one deletes its root volume. */
export class Ec2StoppedSandboxInventory implements StoppedSandboxInventory {
  constructor(
    private readonly api: Ec2SandboxApi,
    private readonly deploymentName: string
  ) {}

  async listStopped(signal?: AbortSignal): Promise<StoppedSandbox[]> {
    const instances = await this.api.listStoppedInstances(
      { key: EC2_DEPLOYMENT_TAG, value: this.deploymentName },
      signal
    );
    return instances.flatMap((instance) => {
      const sessionId = instance.tags[EC2_SESSION_TAG];
      // EC2 filters treat * and ? as wildcards, so the match is confirmed here.
      if (!sessionId || instance.tags[EC2_DEPLOYMENT_TAG] !== this.deploymentName) return [];
      return [
        {
          providerObjectId: instance.instanceId,
          sessionId,
          lastStartedAtMs: instance.launchTimeMs,
        },
      ];
    });
  }

  async delete(providerObjectId: string, signal?: AbortSignal): Promise<void> {
    await terminateEc2Instance(this.api, providerObjectId, signal);
  }
}
