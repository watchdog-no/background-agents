import { describe, expect, it } from "vitest";
import { getModelProvider } from "@open-inspect/shared/model-providers";
import { fakeServiceAccountJson } from "../auth/google-service-account.test-support";
import { describeApiKeyFields } from "./credential-identity";

const vertex = getModelProvider("google-vertex")!;

describe("describeApiKeyFields", () => {
  it("names a service account by its email without the IAM suffix and exposes the key id", async () => {
    const json = await fakeServiceAccountJson({
      client_email: "vertex-runner@my-proj.iam.gserviceaccount.com",
      private_key_id: "abc123",
    });
    const description = describeApiKeyFields(vertex, { serviceAccountJson: json, project: "p" });
    expect(description).toEqual({
      defaultName: "vertex-runner@my-proj",
      keyIds: { serviceAccountJson: "abc123" },
      projectIds: { serviceAccountJson: "demo-project" },
    });
    expect(JSON.stringify(description)).not.toContain("PRIVATE KEY");
  });

  it("omits an invalid or missing project_id", async () => {
    for (const projectId of ["Not A Project", "x", undefined]) {
      const json = await fakeServiceAccountJson({ project_id: projectId });
      expect(describeApiKeyFields(vertex, { serviceAccountJson: json }).projectIds).toEqual({});
    }
  });

  it("keeps an email that is not an IAM address and omits a missing key id", async () => {
    const json = await fakeServiceAccountJson({
      client_email: "robot@example.com",
      private_key_id: undefined,
      project_id: undefined,
    });
    expect(describeApiKeyFields(vertex, { serviceAccountJson: json })).toEqual({
      defaultName: "robot@example.com",
      keyIds: {},
      projectIds: {},
    });
  });

  it("describes nothing for an unparseable value or another provider", () => {
    expect(describeApiKeyFields(vertex, { serviceAccountJson: "{nope" })).toEqual({
      keyIds: {},
      projectIds: {},
    });
    expect(describeApiKeyFields(getModelProvider("openai")!, { OPENAI_API_KEY: "sk-x" })).toEqual({
      keyIds: {},
      projectIds: {},
    });
  });
});

describe("describeApiKeyFields: Amazon Bedrock", () => {
  it("derives no name or key id: the key format is not documented as exposing one", () => {
    const bedrock = getModelProvider("amazon-bedrock")!;
    expect(
      describeApiKeyFields(bedrock, { apiKey: "ABSKQmVkcm9ja0FQSUtleS1hYmM=", region: "us-east-1" })
    ).toEqual({
      keyIds: {},
      projectIds: {},
    });
  });
});
