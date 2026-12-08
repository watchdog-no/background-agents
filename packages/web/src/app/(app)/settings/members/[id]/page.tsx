"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { MemberDetail } from "@/components/settings/member-detail";
import { SettingsMobileHeader } from "@/components/settings/settings-mobile-header";
import { useSettingsIsMobile } from "@/components/settings/settings-viewport-context";
import { ErrorBanner } from "@/components/ui/error-banner";
import { BackIcon } from "@/components/ui/icons";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { useWorkspaceMember } from "@/hooks/use-workspace-administration";

export default function MemberDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { hasPermission } = useCurrentUserAuthorization();
  const canReadMembers = hasPermission("workspace.members.read");
  const { member, loading, notFound, error } = useWorkspaceMember(id ?? null, canReadMembers);
  const isMobile = useSettingsIsMobile();

  const content = !canReadMembers ? (
    <ErrorBanner>You don&apos;t have permission to view workspace members.</ErrorBanner>
  ) : loading ? (
    <p className="text-sm text-muted-foreground">Loading member...</p>
  ) : notFound ? (
    <ErrorBanner>Member not found.</ErrorBanner>
  ) : !member ? (
    <ErrorBanner>Failed to load member details.</ErrorBanner>
  ) : (
    <div className="space-y-4">
      {error && (
        <ErrorBanner>
          Couldn&apos;t refresh member details. Showing the last loaded data.
        </ErrorBanner>
      )}
      <MemberDetail key={member.userId} member={member} />
    </div>
  );

  if (isMobile) {
    return (
      <div className="flex h-full flex-col bg-background">
        <SettingsMobileHeader
          title={member?.displayName ?? member?.email ?? "Member"}
          backHref="/settings?tab=workspace"
          backLabel="Back to Workspace access"
        />
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
          <div className="mx-auto max-w-3xl">{content}</div>
        </div>
      </div>
    );
  }

  return (
    <>
      <Link
        href="/settings?tab=workspace"
        className="mb-6 flex w-fit items-center gap-2 text-sm text-muted-foreground transition hover:text-foreground"
      >
        <BackIcon className="h-4 w-4" />
        Workspace access
      </Link>
      {content}
    </>
  );
}
