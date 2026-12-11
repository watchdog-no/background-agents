import { describe, expect, it } from "vitest";
import { MAX_WEB_PROMPT_CHARS } from "@open-inspect/shared/types/websocket";
import {
  buildNewSessionLink,
  newSessionLinkHref,
  parseNewSessionLinkQuery,
  resolveNewSessionLinkRepository,
  withoutNewSessionLinkParams,
} from "./new-session-link";

const repos = [
  { fullName: "acme/web", name: "web" },
  { fullName: "acme/api", name: "api" },
  { fullName: "other/api", name: "api" },
  { fullName: "group/subgroup/tool", name: "tool" },
];

describe("web intents", () => {
  it("round-trips every form value", () => {
    const href = buildNewSessionLink({
      repositories: ["group/subgroup/tool", "acme/web"],
      prompt: "Fix the warning & open a PR.",
      harness: "claude",
      model: "anthropic/claude-sonnet-5-5",
      source: "runbook",
    });

    expect(href.startsWith("/?")).toBe(true);
    expect(parseNewSessionLinkQuery(href.slice(1))).toEqual({
      repositories: ["group/subgroup/tool", "acme/web"],
      prompt: "Fix the warning & open a PR.",
      harness: "claude",
      model: "anthropic/claude-sonnet-5-5",
      source: "runbook",
      unknown: [],
    });
  });

  it("drops repeated repositories and normalizes bare model ids", () => {
    const link = parseNewSessionLinkQuery(
      "?repository=acme%2Fweb&repository=ACME%2Fweb&repository=%20&model=claude-sonnet-5-5"
    );
    expect(link?.repositories).toEqual(["acme/web"]);
    expect(link?.model).toBe("anthropic/claude-sonnet-5-5");
  });

  it("keeps known values and names the unknown ones", () => {
    expect(parseNewSessionLinkQuery("?prompt=hi&harness=nope&model=nope")).toMatchObject({
      prompt: "hi",
      harness: null,
      model: null,
      unknown: ["harness", "model"],
    });
  });

  it("ignores queries without form values", () => {
    expect(parseNewSessionLinkQuery("?source=onboarding")).toBeNull();
    expect(parseNewSessionLinkQuery("?prompt=%20%20")).toBeNull();
    expect(parseNewSessionLinkQuery("")).toBeNull();
  });

  it("caps the prompt at the web prompt limit", () => {
    const prompt = "x".repeat(MAX_WEB_PROMPT_CHARS + 10);
    const link = parseNewSessionLinkQuery(`?prompt=${prompt}`);
    expect(link?.prompt).toHaveLength(MAX_WEB_PROMPT_CHARS);
  });

  it("does not leave half of a surrogate pair at the cap", () => {
    const prompt = "x".repeat(MAX_WEB_PROMPT_CHARS - 1) + "😀";
    const link = parseNewSessionLinkQuery(`?prompt=${encodeURIComponent(prompt)}`);
    expect(link?.prompt).toBe("x".repeat(MAX_WEB_PROMPT_CHARS - 1));
  });

  it("ignores intent parameters in the fragment", () => {
    expect(newSessionLinkHref("/?foo=bar#&prompt=Fix")).toBeNull();
    expect(newSessionLinkHref("/?prompt=Fix#details")).toBe("/?prompt=Fix#details");
  });

  it("accepts only home-path links that carry form values", () => {
    expect(newSessionLinkHref("/?repository=acme%2Fweb&prompt=hi")).toBe(
      "/?repository=acme%2Fweb&prompt=hi"
    );
    expect(newSessionLinkHref("/?source=onboarding")).toBeNull();
    expect(newSessionLinkHref("/settings?prompt=hi")).toBeNull();
    expect(newSessionLinkHref("//evil.example/?prompt=hi")).toBeNull();
    expect(newSessionLinkHref("https://example.com/?prompt=hi")).toBeNull();
    expect(newSessionLinkHref("?prompt=hi")).toBeNull();
    expect(newSessionLinkHref(undefined)).toBeNull();
  });

  it("removes only its own parameters", () => {
    expect(
      withoutNewSessionLinkParams(
        "?repository=a%2Fb&repository=c%2Fd&prompt=x&harness=claude&model=m&source=y"
      )
    ).toBe("");
    expect(withoutNewSessionLinkParams("?prompt=x&team=t1")).toBe("?team=t1");
  });

  it("resolves full names case-insensitively and bare names only when unique", () => {
    expect(resolveNewSessionLinkRepository("ACME/Web", repos)?.fullName).toBe("acme/web");
    expect(resolveNewSessionLinkRepository("group/subgroup/tool", repos)?.fullName).toBe(
      "group/subgroup/tool"
    );
    expect(resolveNewSessionLinkRepository("web", repos)?.fullName).toBe("acme/web");
    expect(resolveNewSessionLinkRepository("api", repos)).toBeNull();
    expect(resolveNewSessionLinkRepository("missing/web", repos)).toBeNull();
  });
});
