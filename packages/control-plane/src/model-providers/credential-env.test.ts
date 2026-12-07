import { describe, expect, it } from "vitest";
import { getModelProvider } from "@open-inspect/shared/model-providers";
import { credentialFieldsToEnv } from "./credential-env";

const vertex = getModelProvider("google-vertex")!;

describe("credentialFieldsToEnv", () => {
  it("maps strings by envVar and JSON-encodes key/value lists", () => {
    expect(
      credentialFieldsToEnv(vertex.apiKey!.fields, {
        serviceAccountJson: "{}",
        project: "p",
        location: "us-east5",
        labels: { team: "a" },
      })
    ).toEqual({
      GOOGLE_VERTEX_CREDENTIALS_JSON: "{}",
      GOOGLE_VERTEX_PROJECT: "p",
      GOOGLE_VERTEX_LOCATION: "us-east5",
      GOOGLE_VERTEX_LABELS_JSON: '{"team":"a"}',
    });
  });

  it("defaults an unset select to its default and skips empty values and lists", () => {
    expect(
      credentialFieldsToEnv(vertex.apiKey!.fields, {
        serviceAccountJson: "",
        project: "p",
        labels: {},
      })
    ).toEqual({ GOOGLE_VERTEX_PROJECT: "p", GOOGLE_VERTEX_LOCATION: "global" });
  });

  it("does not default a select that was explicitly cleared", () => {
    expect(credentialFieldsToEnv(vertex.apiKey!.fields, { project: "p", location: "" })).toEqual({
      GOOGLE_VERTEX_PROJECT: "p",
    });
  });

  it("ignores fields without an envVar and values of the wrong shape", () => {
    const noop = getModelProvider("noop")!;
    expect(
      credentialFieldsToEnv(noop.apiKey!.fields, {
        NOOP_API_KEY: "k",
        project: "p",
        region: "test",
        labels: { a: "b" },
      })
    ).toEqual({ NOOP_API_KEY: "k" });
    expect(credentialFieldsToEnv(vertex.apiKey!.fields, { project: { a: "b" } })).toEqual({
      GOOGLE_VERTEX_LOCATION: "global",
    });
  });
});

describe("credentialFieldsToEnv: Amazon Bedrock", () => {
  const bedrock = getModelProvider("amazon-bedrock")!;

  it("injects the bearer key and the app-owned region name, nothing generic", () => {
    const env = credentialFieldsToEnv(bedrock.apiKey!.fields, {
      apiKey: "ABSKxyz",
      region: "eu-west-1",
    });
    expect(env).toEqual({ AWS_BEARER_TOKEN_BEDROCK: "ABSKxyz", AWS_BEDROCK_REGION: "eu-west-1" });
    expect(
      Object.keys(env).filter((name) => /^AWS_(REGION|ACCESS|SECRET|SESSION|PROFILE)/.test(name))
    ).toEqual([]);
  });

  it("defaults an unset region and gives keyless mode the region only", () => {
    expect(credentialFieldsToEnv(bedrock.apiKey!.fields, { apiKey: "ABSKxyz" })).toEqual({
      AWS_BEARER_TOKEN_BEDROCK: "ABSKxyz",
      AWS_BEDROCK_REGION: "us-east-1",
    });
    expect(credentialFieldsToEnv(bedrock.subscription!.fields!, {})).toEqual({
      AWS_BEDROCK_REGION: "us-east-1",
    });
    expect(credentialFieldsToEnv(bedrock.subscription!.fields!, { region: "us-west-2" })).toEqual({
      AWS_BEDROCK_REGION: "us-west-2",
    });
  });
});
