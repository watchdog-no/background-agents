// @vitest-environment jsdom

import { act, renderHook, waitFor } from "@testing-library/react";
import { USER_MERGE_COUNT_KEYS } from "@open-inspect/shared/rbac";
import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearAuthSessionCache, useAuthSession } from "@/lib/auth-session";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { useWorkspaceAdministration, useWorkspaceMember } from "./use-workspace-administration";

vi.mock("@/lib/auth-session", () => ({
  useAuthSession: vi.fn(),
  clearAuthSessionCache: vi.fn(),
}));
vi.mock("@/lib/browser-api-fetch", () => ({ browserApiFetch: vi.fn() }));

const wrapper = ({ children }: { children: ReactNode }) => (
  <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>{children}</SWRConfig>
);

const member = {
  userId: "11111111111111111111111111111111",
  displayName: "Ada",
  email: "ada@example.com",
  avatarUrl: null,
  suspendedAt: null,
  role: { id: "role_builtin_member", key: "member" as const, name: "Member" },
  connectedProviders: ["github"],
  createdAt: 1,
};

const zeroCounts = Object.fromEntries(USER_MERGE_COUNT_KEYS.map((key) => [key, 0]));

describe("useWorkspaceAdministration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAuthSession).mockReturnValue({ data: null, status: "unauthenticated" });
    vi.mocked(browserApiFetch).mockResolvedValue(new Response(null, { status: 204 }));
  });

  it("sends the simplified role and suspension mutation contracts", async () => {
    const { result } = renderHook(
      () => useWorkspaceAdministration({ readMembers: false, readRoles: false }),
      { wrapper }
    );

    await act(() => result.current.updateMember(member, { kind: "role", roleId: "role_release" }));
    await act(() => result.current.updateMember(member, { kind: "status", suspended: true }));

    expect(browserApiFetch).toHaveBeenNthCalledWith(
      1,
      `/api/members/${member.userId}/role`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ roleId: "role_release" }) })
    );
    expect(browserApiFetch).toHaveBeenNthCalledWith(
      2,
      `/api/members/${member.userId}/status`,
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ suspended: true }) })
    );
  });

  it("treats self-suspension as successful and clears the authenticated session cache", async () => {
    vi.mocked(useAuthSession).mockReturnValue({
      data: { user: { id: member.userId, name: "Ada", email: "ada@example.com", image: null } },
      status: "authenticated",
    });
    vi.mocked(clearAuthSessionCache).mockResolvedValue(undefined);
    const { result } = renderHook(
      () => useWorkspaceAdministration({ readMembers: false, readRoles: false }),
      { wrapper }
    );

    await expect(
      act(() => result.current.updateMember(member, { kind: "status", suspended: true }))
    ).resolves.toBeUndefined();

    expect(clearAuthSessionCache).toHaveBeenCalledTimes(1);
  });

  const mergeInput = {
    sourceUserId: "22222222222222222222222222222222",
    targetUserId: member.userId,
  };

  it("posts merge previews and merges, parsing the responses", async () => {
    const workspaceMember = {
      userId: member.userId,
      displayName: "Ada",
      email: "ada@example.com",
      suspendedAt: null,
      role: member.role,
      connectedProviders: ["github"],
    };
    vi.mocked(browserApiFetch)
      .mockResolvedValueOnce(
        Response.json({
          source: {
            member: { ...workspaceMember, userId: mergeInput.sourceUserId },
            identities: [{ provider: "slack", login: null, email: null }],
          },
          target: { member: workspaceMember, identities: [] },
          blocker: null,
          counts: { ...zeroCounts, sessionsRepointed: 2 },
        })
      )
      .mockResolvedValueOnce(
        Response.json({ ...mergeInput, counts: { ...zeroCounts, sessionsRepointed: 2 } })
      );
    const { result } = renderHook(
      () => useWorkspaceAdministration({ readMembers: false, readRoles: false }),
      { wrapper }
    );

    await expect(result.current.previewMerge(mergeInput)).resolves.toMatchObject({
      counts: { ...zeroCounts, sessionsRepointed: 2 },
    });
    await expect(act(() => result.current.mergeMembers(mergeInput))).resolves.toMatchObject({
      counts: { ...zeroCounts, sessionsRepointed: 2 },
    });

    expect(browserApiFetch).toHaveBeenNthCalledWith(
      1,
      "/api/members/merge/preview",
      expect.objectContaining({ method: "POST", body: JSON.stringify(mergeInput) })
    );
    expect(browserApiFetch).toHaveBeenNthCalledWith(
      2,
      "/api/members/merge",
      expect.objectContaining({ method: "POST", body: JSON.stringify(mergeInput) })
    );
  });

  it("surfaces the server's reason when a merge is refused", async () => {
    vi.mocked(browserApiFetch).mockResolvedValueOnce(
      Response.json(
        { error: "Give both members the same role", code: "role_conflict" },
        {
          status: 409,
        }
      )
    );
    const { result } = renderHook(
      () => useWorkspaceAdministration({ readMembers: false, readRoles: false }),
      { wrapper }
    );

    await expect(result.current.mergeMembers(mergeInput)).rejects.toThrow(
      "Give both members the same role"
    );
  });

  it("completes a committed merge locally while the refresh is pending or failing", async () => {
    const target = {
      userId: member.userId,
      displayName: "Ada",
      email: "ada@example.com",
      suspendedAt: null,
      role: member.role,
      connectedProviders: ["github"],
    };
    const source = { ...target, userId: mergeInput.sourceUserId, email: "ada@corp.example" };
    const role = { ...member.role, description: null, permissions: [], assignmentCount: 2 };
    let membersRequests = 0;
    let rolesRequests = 0;
    vi.mocked(browserApiFetch).mockImplementation(async (path) => {
      if (path === "/api/members") {
        membersRequests += 1;
        return membersRequests === 1 ? Response.json([target, source]) : new Promise(() => {});
      }
      if (path === "/api/roles") {
        rolesRequests += 1;
        return rolesRequests === 1 ? Response.json([role]) : new Response(null, { status: 503 });
      }
      if (path === "/api/members/merge")
        return Response.json({ ...mergeInput, counts: zeroCounts });
      throw new Error(`Unexpected request ${path}`);
    });
    const { result } = renderHook(
      () => useWorkspaceAdministration({ readMembers: true, readRoles: true }),
      { wrapper }
    );
    await waitFor(() => expect(result.current.members).toHaveLength(2));

    await act(() => result.current.mergeMembers(mergeInput));

    expect(result.current.members.map(({ userId }) => userId)).toEqual([target.userId]);
    expect(result.current.roles[0]?.assignmentCount).toBe(1);
    await waitFor(() => expect(result.current.refreshError).toBeDefined());
    expect(result.current.error).toBeUndefined();
    expect(result.current.members.map(({ userId }) => userId)).toEqual([target.userId]);
  });

  it("loads member details via useWorkspaceMember and flags 404/400 as notFound", async () => {
    vi.mocked(browserApiFetch)
      .mockResolvedValueOnce(
        Response.json({
          userId: member.userId,
          displayName: "Ada",
          email: "ada@example.com",
          emailVerified: true,
          avatarUrl: null,
          suspendedAt: null,
          createdAt: 1000,
          updatedAt: 2000,
          role: member.role,
          connectedProviders: ["github", "slack"],
          identities: [
            {
              id: "id-1",
              provider: "github",
              providerUserId: "583231",
              login: "ada-gh",
              email: "ada@example.com",
              createdAt: 1000,
            },
          ],
          teams: [],
          counts: {
            sessions: 2,
            sharedSessions: 0,
            automations: 1,
            memories: 0,
            skillProfiles: 0,
            scmTokens: 1,
            modelProviderConnections: 0,
            activeBrowserSessions: 1,
            personalAccessTokens: 0,
          },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 404 }));

    const loaded = renderHook(() => useWorkspaceMember(member.userId, true), { wrapper });
    await waitFor(() => expect(loaded.result.current.member?.userId).toBe(member.userId));
    expect(loaded.result.current.notFound).toBe(false);
    expect(loaded.result.current.member?.identities).toHaveLength(1);

    const missing = renderHook(() => useWorkspaceMember("22222222222222222222222222222222", true), {
      wrapper,
    });
    await waitFor(() => expect(missing.result.current.notFound).toBe(true));
    expect(missing.result.current.error).toBeUndefined();
  });
});
