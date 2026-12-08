// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { EffectiveAuthorization, WorkspaceMemberDetail } from "@open-inspect/shared/rbac";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useWorkspaceAdministration } from "@/hooks/use-workspace-administration";
import { MemberDetail } from "./member-detail";

expect.extend(matchers);

const routerMocks = vi.hoisted(() => ({ replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: routerMocks.replace }),
}));
vi.mock("@/hooks/use-current-user-authorization", () => ({
  useCurrentUserAuthorization: vi.fn(),
}));
vi.mock("@/hooks/use-workspace-administration", () => ({
  useWorkspaceAdministration: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const baseMember: WorkspaceMemberDetail = {
  userId: "11111111111111111111111111111111",
  displayName: "Sam",
  email: "sam@example.com",
  emailVerified: true,
  avatarUrl: null,
  suspendedAt: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_001_000_000,
  role: { id: "role_builtin_member", key: "member", name: "Member" },
  connectedProviders: ["github", "slack"],
  identities: [
    {
      id: "ident-gh",
      provider: "github",
      providerUserId: "583231",
      login: "sam-gh",
      email: "sam@example.com",
      createdAt: 1_700_000_000_000,
    },
    {
      id: "ident-slack",
      provider: "slack",
      providerUserId: "U0SLACK",
      login: null,
      email: "sam@corp.example",
      createdAt: 1_700_000_500_000,
    },
  ],
  teams: [
    {
      teamId: "team-1",
      teamName: "Platform",
      teamSlug: "platform",
      role: "lead",
      archivedAt: null,
      createdAt: 1_700_000_200_000,
    },
  ],
  counts: {
    sessions: 12,
    sharedSessions: 3,
    automations: 2,
    memories: 4,
    skillProfiles: 1,
    scmTokens: 1,
    modelProviderConnections: 2,
    activeBrowserSessions: 1,
    personalAccessTokens: 3,
  },
};

const adminAuth: EffectiveAuthorization = {
  userId: "adad0000000000000000000000000000",
  suspendedAt: null,
  role: { id: "role_builtin_administrator", key: "administrator", name: "Administrator" },
  permissions: [
    "workspace.members.read",
    "workspace.roles.read",
    "workspace.members.manage",
    "workspace.members.merge",
  ],
};

beforeEach(() => {
  vi.mocked(useCurrentUserAuthorization).mockReturnValue({
    authorization: adminAuth,
    loading: false,
    error: null,
    hasPermission: (id) => adminAuth.permissions.includes(id),
  });
  vi.mocked(useWorkspaceAdministration).mockReturnValue({
    members: [
      {
        userId: baseMember.userId,
        displayName: baseMember.displayName,
        email: baseMember.email,
        suspendedAt: baseMember.suspendedAt,
        role: baseMember.role,
        connectedProviders: baseMember.connectedProviders,
      },
      {
        userId: adminAuth.userId,
        displayName: "Ada",
        email: "ada@example.com",
        suspendedAt: null,
        role: adminAuth.role,
        connectedProviders: ["github"],
      },
    ],
    roles: [
      {
        id: "role_builtin_member",
        key: "member",
        name: "Member",
        description: null,
        permissions: [],
        assignmentCount: 1,
      },
      {
        id: "role_builtin_administrator",
        key: "administrator",
        name: "Administrator",
        description: null,
        permissions: [],
        assignmentCount: 1,
      },
    ],
    loading: false,
    error: undefined,
    refreshError: undefined,
    updateMember: vi.fn().mockResolvedValue(undefined),
    previewMerge: vi.fn(),
    mergeMembers: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("MemberDetail", () => {
  it("renders account metadata, connected profiles, teams, and record counts", () => {
    render(<MemberDetail member={baseMember} />);

    expect(screen.getByRole("heading", { name: "Sam" })).toBeInTheDocument();
    expect(screen.getByText(baseMember.userId)).toBeInTheDocument();
    expect(screen.getByText("GitHub")).toBeInTheDocument();
    expect(screen.getByText("sam-gh")).toBeInTheDocument();
    expect(screen.getByText("ID: 583231")).toBeInTheDocument();
    expect(screen.getByText("Slack")).toBeInTheDocument();
    expect(screen.getByText("ID: U0SLACK")).toBeInTheDocument();
    expect(screen.getByText(/differs from account email/)).toBeInTheDocument();

    const teamLink = screen.getByRole("link", { name: /Platform/ });
    expect(teamLink).toHaveAttribute("href", "/settings/teams/team-1");
    expect(screen.getByText("Lead")).toBeInTheDocument();

    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText("Personal memories")).toBeInTheDocument();
    expect(screen.getByText("Active access tokens")).toBeInTheDocument();
  });

  it("explains withheld Owner identities cleanly", () => {
    render(
      <MemberDetail
        member={{
          ...baseMember,
          role: { id: "role_builtin_owner", key: "owner", name: "Owner" },
          connectedProviders: null,
          identities: null,
        }}
      />
    );

    expect(
      screen.getByText("Linked sign-ins for Owner accounts are visible only to workspace Owners.")
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Suspend" })).toBeDisabled();
  });

  it("copies the canonical member ID to the clipboard", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(<MemberDetail member={baseMember} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy member ID" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(baseMember.userId));
  });

  it("updates role and suspension status via workspace administration actions", async () => {
    const user = userEvent.setup();
    const updateMember = vi.fn().mockResolvedValue(undefined);
    vi.mocked(useWorkspaceAdministration).mockReturnValue({
      ...vi.mocked(useWorkspaceAdministration).mock.results[0]?.value,
      members: [
        {
          userId: baseMember.userId,
          displayName: baseMember.displayName,
          email: baseMember.email,
          suspendedAt: baseMember.suspendedAt,
          role: baseMember.role,
          connectedProviders: baseMember.connectedProviders,
        },
      ],
      roles: [
        {
          id: "role_builtin_member",
          key: "member",
          name: "Member",
          description: null,
          permissions: [],
          assignmentCount: 1,
        },
        {
          id: "role_builtin_administrator",
          key: "administrator",
          name: "Administrator",
          description: null,
          permissions: [],
          assignmentCount: 0,
        },
      ],
      loading: false,
      error: undefined,
      refreshError: undefined,
      updateMember,
      previewMerge: vi.fn(),
      mergeMembers: vi.fn(),
    });

    render(<MemberDetail member={baseMember} />);
    await user.click(screen.getByRole("combobox", { name: "Role for Sam" }));
    await user.click(await screen.findByRole("option", { name: "Administrator" }));
    expect(updateMember).toHaveBeenCalledWith(baseMember, {
      kind: "role",
      roleId: "role_builtin_administrator",
    });

    await user.click(screen.getByRole("button", { name: "Suspend" }));
    expect(updateMember).toHaveBeenCalledWith(baseMember, {
      kind: "status",
      suspended: true,
    });
  });
});
