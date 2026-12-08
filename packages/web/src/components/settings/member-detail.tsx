"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { MemberIdentityDetail, WorkspaceMemberDetail } from "@open-inspect/shared/rbac";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ErrorBanner } from "@/components/ui/error-banner";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useWorkspaceAdministration } from "@/hooks/use-workspace-administration";
import { formatProviderLabel } from "./member-merge-summary";
import { MergeMembersDialog } from "./merge-members-dialog";

function formatTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toLocaleString();
}

function formatDate(timestampMs: number): string {
  return new Date(timestampMs).toLocaleDateString();
}

const RECORD_COUNT_ITEMS: ReadonlyArray<{
  key: keyof WorkspaceMemberDetail["counts"];
  label: string;
}> = [
  { key: "sessions", label: "Sessions" },
  { key: "sharedSessions", label: "Shared sessions" },
  { key: "automations", label: "Automations" },
  { key: "memories", label: "Personal memories" },
  { key: "skillProfiles", label: "Skill profiles" },
  { key: "scmTokens", label: "Source control connections" },
  { key: "modelProviderConnections", label: "Model provider connections" },
  { key: "activeBrowserSessions", label: "Active browser sessions" },
  { key: "personalAccessTokens", label: "Active access tokens" },
];

/**
 * Displays full account, linked-profile, team, and record details for one workspace member,
 * along with authorized role, suspension, and account-merge controls.
 */
export function MemberDetail({ member }: { member: WorkspaceMemberDetail }) {
  const router = useRouter();
  const { authorization, hasPermission } = useCurrentUserAuthorization();
  const canReadMembers = hasPermission("workspace.members.read");
  const canReadRoles = hasPermission("workspace.roles.read");
  const canManage = hasPermission("workspace.members.manage");
  const canAssignRoles = canManage && canReadRoles;
  const canTransfer = hasPermission("workspace.transfer_ownership");
  const canMerge = canReadMembers && hasPermission("workspace.members.merge");
  const {
    members,
    roles,
    loading: adminLoading,
    error: adminError,
    refreshError: adminRefreshError,
    updateMember,
    previewMerge,
    mergeMembers,
  } = useWorkspaceAdministration({
    readMembers: canReadMembers,
    readRoles: canReadRoles,
  });

  const [pending, setPending] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const copyResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
    };
  }, []);

  // Until the members list finishes loading, treat an unsuspended Owner conservatively so we
  // never briefly enable demoting or suspending the sole active Owner.
  const unsuspendedOwnerCount =
    members.length > 0
      ? members.filter((entry) => entry.role.key === "owner" && entry.suspendedAt === null).length
      : member.role.key === "owner" && member.suspendedAt === null
        ? 1
        : 0;
  const isSoleUnsuspendedOwner =
    member.role.key === "owner" && member.suspendedAt === null && unsuspendedOwnerCount === 1;
  // Role and merge controls depend on the roles and members lists; hold them back until loaded.
  const adminReady = !adminLoading && !adminError;
  const canEditRole =
    canAssignRoles &&
    adminReady &&
    (member.role.key !== "owner" || (canTransfer && !isSoleUnsuspendedOwner));
  const canChangeStatus =
    canManage && (member.role.key !== "owner" || (canTransfer && !isSoleUnsuspendedOwner));

  async function mutate(action: () => Promise<void>) {
    setMutationError(null);
    setPending(true);
    try {
      await action();
    } catch (cause) {
      setMutationError(cause instanceof Error ? cause.message : "Member update failed");
    } finally {
      setPending(false);
    }
  }

  async function copyMemberId() {
    if (!navigator.clipboard?.writeText) {
      toast.error("Clipboard unavailable — copy the ID manually.");
      return;
    }
    try {
      await navigator.clipboard.writeText(member.userId);
      setCopiedId(true);
      if (copyResetTimer.current) clearTimeout(copyResetTimer.current);
      copyResetTimer.current = setTimeout(() => setCopiedId(false), 2000);
    } catch {
      toast.error("Couldn't copy member ID.");
    }
  }

  const displayName = member.displayName ?? member.email ?? member.userId;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="truncate text-xl font-semibold text-foreground">{displayName}</h2>
            <Badge variant={member.suspendedAt === null ? "pr-merged" : "pr-closed"}>
              {member.suspendedAt === null ? "Active" : "Suspended"}
            </Badge>
          </div>
          <p className="truncate text-sm text-muted-foreground">
            {member.email ? (
              <>
                {member.email} · {member.emailVerified ? "Verified" : "Unverified"}
              </>
            ) : (
              "No email"
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canEditRole ? (
            <Select
              value={member.role.id}
              disabled={pending}
              onValueChange={(roleId) =>
                void mutate(() => updateMember(member, { kind: "role", roleId }))
              }
            >
              <SelectTrigger
                className="w-44"
                aria-label={`Role for ${member.displayName ?? member.userId}`}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {roles
                  .filter(
                    (role) => role.key !== "owner" || canTransfer || role.id === member.role.id
                  )
                  .map((role) => (
                    <SelectItem key={role.id} value={role.id}>
                      {role.name}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          ) : (
            <Badge>{member.role.name}</Badge>
          )}
          <Button
            variant="outline"
            disabled={!canChangeStatus || pending}
            onClick={() =>
              void mutate(() =>
                updateMember(member, {
                  kind: "status",
                  suspended: member.suspendedAt === null,
                })
              )
            }
          >
            {member.suspendedAt === null ? "Suspend" : "Restore"}
          </Button>
          {canMerge && adminReady && members.length > 1 && (
            <Button variant="outline" disabled={pending} onClick={() => setMergeOpen(true)}>
              Merge account
            </Button>
          )}
        </div>
      </div>

      {mutationError && <ErrorBanner>{mutationError}</ErrorBanner>}
      {adminError && (
        <ErrorBanner>
          Couldn&apos;t load the member or role lists. Role and merge controls are unavailable.
        </ErrorBanner>
      )}
      {adminRefreshError && !adminError && (
        <ErrorBanner>
          Couldn&apos;t refresh the member or role lists. Data may be stale.
        </ErrorBanner>
      )}

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          Account details
        </h3>
        <dl className="grid gap-4 rounded-lg border border-border p-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            <dt className="text-xs text-muted-foreground">Member ID</dt>
            <dd className="flex items-center gap-2">
              <code className="break-all font-mono text-xs text-foreground">{member.userId}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                aria-label="Copy member ID"
                onClick={() => void copyMemberId()}
              >
                {copiedId ? (
                  <CheckIcon className="size-3.5 text-success" />
                ) : (
                  <CopyIcon className="size-3.5" />
                )}
              </Button>
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">Email</dt>
            <dd className="text-sm text-foreground">
              {member.email ?? "None"}
              {member.email && (
                <span className="ml-2 text-xs text-muted-foreground">
                  ({member.emailVerified ? "verified" : "unverified"})
                </span>
              )}
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">Workspace role</dt>
            <dd className="text-sm text-foreground">{member.role.name}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">Status</dt>
            <dd className="text-sm text-foreground">
              {member.suspendedAt === null
                ? "Active"
                : `Suspended (${formatTimestamp(member.suspendedAt)})`}
            </dd>
          </div>
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">Created</dt>
            <dd className="text-sm text-foreground">{formatTimestamp(member.createdAt)}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">Last updated</dt>
            <dd className="text-sm text-foreground">{formatTimestamp(member.updatedAt)}</dd>
          </div>
        </dl>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          Connected profiles
        </h3>
        <div className="divide-y divide-border rounded-lg border border-border">
          {member.identities === null ? (
            <p className="p-4 text-sm text-muted-foreground">
              Linked sign-ins for Owner accounts are visible only to workspace Owners.
            </p>
          ) : member.identities.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">
              No connected profiles linked to this account.
            </p>
          ) : (
            member.identities.map((identity) => (
              <ConnectedProfileRow
                key={identity.id}
                identity={identity}
                canonicalEmail={member.email}
              />
            ))
          )}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          Teams
        </h3>
        <div className="divide-y divide-border rounded-lg border border-border">
          {member.teams.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">Not a member of any teams.</p>
          ) : (
            member.teams.map((team) => (
              <Link
                key={team.teamId}
                href={`/settings/teams/${encodeURIComponent(team.teamId)}`}
                className="flex flex-wrap items-center justify-between gap-2 p-4 transition hover:bg-muted/40"
              >
                <span className="min-w-0">
                  <span className="block font-medium text-foreground">{team.teamName}</span>
                  <span className="block text-xs text-muted-foreground">{team.teamSlug}</span>
                </span>
                <span className="flex flex-wrap items-center gap-2">
                  <Badge variant={team.role === "lead" ? "info" : "default"}>
                    {team.role === "lead" ? "Lead" : "Member"}
                  </Badge>
                  {team.archivedAt !== null && <Badge>Archived</Badge>}
                  <span className="text-xs text-muted-foreground">
                    Joined {formatDate(team.createdAt)}
                  </span>
                </span>
              </Link>
            ))
          )}
        </div>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">
          Account records
        </h3>
        <dl className="grid gap-3 sm:grid-cols-3">
          {RECORD_COUNT_ITEMS.map(({ key, label }) => (
            <div key={key} className="rounded-lg border border-border p-3">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums text-foreground">
                {member.counts[key].toLocaleString()}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      {canMerge && (
        <MergeMembersDialog
          open={mergeOpen}
          onOpenChange={setMergeOpen}
          members={members}
          currentUserId={authorization?.userId ?? null}
          initialTargetUserId={member.userId}
          previewMerge={previewMerge}
          mergeMembers={mergeMembers}
          onMerged={(result) => {
            if (result.sourceUserId === member.userId) {
              router.replace("/settings?tab=workspace");
            }
          }}
        />
      )}
    </div>
  );
}

function ConnectedProfileRow({
  identity,
  canonicalEmail,
}: {
  identity: MemberIdentityDetail;
  canonicalEmail: string | null;
}) {
  const emailDiffers =
    identity.email !== null &&
    canonicalEmail !== null &&
    identity.email.toLowerCase() !== canonicalEmail.toLowerCase();

  return (
    <div className="flex flex-wrap items-start justify-between gap-3 p-4">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge>{formatProviderLabel(identity.provider)}</Badge>
          {identity.login && (
            <span className="truncate text-sm font-medium text-foreground">{identity.login}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {identity.email && (
            <span>
              {identity.email}
              {emailDiffers && (
                <span className="ml-1 text-warning">(differs from account email)</span>
              )}
            </span>
          )}
          <span className="font-mono">ID: {identity.providerUserId}</span>
        </div>
      </div>
      <span className="text-xs text-muted-foreground">Linked {formatDate(identity.createdAt)}</span>
    </div>
  );
}
