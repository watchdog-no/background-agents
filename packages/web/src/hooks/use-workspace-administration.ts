"use client";

import useSWR, { useSWRConfig } from "swr";
import {
  memberMergePreviewSchema,
  memberMergeResultSchema,
  roleListResponseSchema,
  workspaceMemberDetailSchema,
  workspaceMemberListResponseSchema,
  type EffectiveAuthorization,
  type MemberMergeInput,
  type MemberMergePreview,
  type MemberMergeResult,
  type RoleSummary,
  type WorkspaceMember,
  type WorkspaceMemberDetail,
} from "@open-inspect/shared/rbac";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { clearAuthSessionCache, useAuthSession } from "@/lib/auth-session";
import { currentUserAuthorizationKey } from "./use-current-user-authorization";

class MemberRequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "MemberRequestError";
  }
}

/** SWR cache key for a single workspace member's detail view. */
function memberDetailKey(userId: string): `/api/members/${string}` {
  return `/api/members/${encodeURIComponent(userId)}`;
}

async function fetchMembers(): Promise<WorkspaceMember[]> {
  const response = await browserApiFetch("/api/members");
  if (!response.ok) throw new Error(`Members request failed (${response.status})`);
  return workspaceMemberListResponseSchema.parse(await response.json());
}

async function fetchMemberDetail(path: `/api/members/${string}`): Promise<WorkspaceMemberDetail> {
  const response = await browserApiFetch(path);
  if (!response.ok) {
    throw new MemberRequestError(response.status, `Member request failed (${response.status})`);
  }
  return workspaceMemberDetailSchema.parse(await response.json());
}

/** Loads full details for one workspace member when the current user may read members. */
export function useWorkspaceMember(userId: string | null, enabled: boolean) {
  const key = enabled && userId ? memberDetailKey(userId) : null;
  const result = useSWR(key, fetchMemberDetail);
  const notFound =
    result.error instanceof MemberRequestError &&
    (result.error.status === 404 || result.error.status === 400);
  return {
    member: result.data ?? null,
    loading: enabled && result.isLoading,
    notFound,
    error: notFound ? undefined : result.error,
    refresh: () => result.mutate(),
  };
}

async function fetchRoles(): Promise<RoleSummary[]> {
  const response = await browserApiFetch("/api/roles");
  if (!response.ok) throw new Error(`Roles request failed (${response.status})`);
  return roleListResponseSchema.parse(await response.json());
}

async function postMemberMerge(path: `/api/${string}`, input: MemberMergeInput): Promise<unknown> {
  const response = await browserApiFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Member merge failed (${response.status})`;
    throw new Error(message);
  }
  return body;
}

/**
 * Provides the workspace members and roles the current user may read, plus authorized member updates.
 */
export function useWorkspaceAdministration(input: { readMembers: boolean; readRoles: boolean }) {
  const { mutate } = useSWRConfig();
  const { data: session } = useAuthSession();
  const members = useSWR(input.readMembers ? "/api/members" : null, fetchMembers);
  const roles = useSWR(input.readRoles ? "/api/roles" : null, fetchRoles);

  async function updateMember(
    user: WorkspaceMember,
    action: { kind: "role"; roleId: string } | { kind: "status"; suspended: boolean }
  ): Promise<void> {
    const path =
      action.kind === "role"
        ? (`/api/members/${encodeURIComponent(user.userId)}/role` as const)
        : (`/api/members/${encodeURIComponent(user.userId)}/status` as const);
    const body =
      action.kind === "role" ? { roleId: action.roleId } : { suspended: action.suspended };
    const response = await browserApiFetch(path, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Member update failed (${response.status})`);

    const nextRole =
      action.kind === "role" ? roles.data?.find(({ id }) => id === action.roleId) : null;
    const nextSuspendedAt =
      action.kind === "status" ? (action.suspended ? Date.now() : null) : undefined;
    try {
      await Promise.all([
        members.mutate(
          (current) =>
            current?.map((member) => {
              if (member.userId !== user.userId) return member;
              if (action.kind === "status") {
                return { ...member, suspendedAt: nextSuspendedAt ?? null };
              }
              return nextRole ? { ...member, role: roleReference(nextRole) } : member;
            }),
          { revalidate: false }
        ),
        mutate<WorkspaceMemberDetail>(
          memberDetailKey(user.userId),
          (current) => {
            if (!current) return current;
            if (action.kind === "status") {
              return { ...current, suspendedAt: nextSuspendedAt ?? null };
            }
            return nextRole ? { ...current, role: roleReference(nextRole) } : current;
          },
          { revalidate: false }
        ),
      ]);

      if (action.kind === "role" && nextRole && nextRole.id !== user.role.id) {
        await roles.mutate(
          (current) =>
            current?.map((role) => ({
              ...role,
              assignmentCount:
                role.id === user.role.id
                  ? Math.max(0, role.assignmentCount - 1)
                  : role.id === nextRole.id
                    ? role.assignmentCount + 1
                    : role.assignmentCount,
            })),
          { revalidate: false }
        );
      }

      if (session?.user?.id === user.userId) {
        const authorizationKey = currentUserAuthorizationKey(user.userId);
        if (action.kind === "status" && action.suspended) {
          await Promise.all([
            clearAuthSessionCache(),
            mutate(authorizationKey, undefined, { revalidate: false }),
          ]);
        } else if (action.kind === "role" && nextRole) {
          await mutate<EffectiveAuthorization>(
            authorizationKey,
            (current) =>
              current
                ? {
                    ...current,
                    role: roleReference(nextRole),
                    permissions: nextRole.permissions,
                  }
                : current,
            { revalidate: false }
          );
        }
      }
    } catch {
      // The server mutation already committed. Cache maintenance must never
      // turn that success into a retryable-looking mutation failure.
    }
  }

  async function previewMerge(merge: MemberMergeInput): Promise<MemberMergePreview> {
    return memberMergePreviewSchema.parse(
      await postMemberMerge("/api/members/merge/preview", merge)
    );
  }

  async function mergeMembers(merge: MemberMergeInput): Promise<MemberMergeResult> {
    const result = memberMergeResultSchema.parse(
      await postMemberMerge("/api/members/merge", merge)
    );
    // The merge committed: reflect the known deletion locally so it completes now, whatever the
    // network does next. Revalidation runs in the background and reports through `refreshError`.
    const removedRoleId = members.data?.find((member) => member.userId === merge.sourceUserId)?.role
      .id;
    await Promise.all([
      members.mutate(
        (current) => current?.filter((member) => member.userId !== merge.sourceUserId),
        { revalidate: false }
      ),
      roles.mutate(
        (current) =>
          current?.map((role) =>
            role.id === removedRoleId
              ? { ...role, assignmentCount: Math.max(0, role.assignmentCount - 1) }
              : role
          ),
        { revalidate: false }
      ),
      mutate(memberDetailKey(merge.sourceUserId), undefined, { revalidate: false }),
    ]);
    void Promise.all([
      members.mutate(),
      roles.mutate(),
      mutate(memberDetailKey(merge.targetUserId)),
    ]).catch(() => undefined);
    return result;
  }

  // A failure before any data loaded blocks the page; one while refreshing loaded data does not.
  const loadError =
    (members.data === undefined ? members.error : undefined) ??
    (roles.data === undefined ? roles.error : undefined);

  return {
    members: members.data ?? [],
    roles: roles.data ?? [],
    loading: (input.readMembers && members.isLoading) || (input.readRoles && roles.isLoading),
    error: loadError,
    refreshError: loadError ? undefined : (members.error ?? roles.error),
    updateMember,
    previewMerge,
    mergeMembers,
  };
}

function roleReference(role: RoleSummary): WorkspaceMember["role"] {
  return { id: role.id, key: role.key, name: role.name };
}
