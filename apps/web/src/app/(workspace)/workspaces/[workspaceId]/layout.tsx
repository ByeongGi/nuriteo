import { getMfaStatus } from "@/services/mfa/api.ts";
import { listNotifications } from "@/services/notifications/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import { cookies, headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { Suspense } from "react";
import type { ReactNode } from "react";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { AppShell, AppShellLoading } from "#src/app/_components/app-shell.tsx";
import { WorkspaceNavigation } from "@/app/(workspace)/_components/workspace-navigation.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";
import { parseThemeMode, THEME_COOKIE_NAME } from "#src/lib/theme.ts";

export default async function WorkspaceLayout({
  children,
  params
}: Readonly<{ children: ReactNode; params: Promise<{ workspaceId: string }> }>) {
  const t = await getMessages();
  return (
    <Suspense fallback={<AppShellLoading label={t.shell.loadingWorkspaces} />}>
      <WorkspaceSessionBoundary params={params}>{children}</WorkspaceSessionBoundary>
    </Suspense>
  );
}

async function WorkspaceSessionBoundary({
  children,
  params
}: Readonly<{ children: ReactNode; params: Promise<{ workspaceId: string }> }>) {
  const { workspaceId } = await params;

  try {
    const client = await createServerApiClient();
    const workspaceRequest = getCurrentWorkspaces(client);
    workspaceRequest.catch(() => undefined);
    const notificationRequest = listNotifications(client, { limit: 1 }).catch(() => undefined);
    const maintenanceRequest = client
      .get<{ readonly readOnly: boolean; readonly phase: string }>("/maintenance")
      .then((response) => response.data)
      .catch(() => undefined);
    const [current, mfa] = await Promise.all([getCurrentUser(client), getMfaStatus(client)]);
    // A restricted Session is refused by every other endpoint, so leave before awaiting them.
    if (mfa.data.restricted) redirect("/mfa");
    const [workspaceResult, notifications, maintenance] = await Promise.all([
      workspaceRequest,
      notificationRequest,
      maintenanceRequest
    ]);

    const workspace = workspaceResult.data.workspaces.find((item) => item.storageScopeId === workspaceId);
    if (workspace === undefined) redirect("/workspaces");

    const cookieStore = await cookies();
    const themeMode = parseThemeMode(cookieStore.get(THEME_COOKIE_NAME)?.value);

    return (
      <AppShell
        area="workspace"
        displayName={current.data.user.display_name}
        email={current.data.user.email}
        isInstanceAdmin={current.data.user.is_instance_admin}
        maintenanceReadOnly={maintenance?.readOnly}
        navigation={
          <WorkspaceNavigation
            organization={workspace.ownerType === "organization"}
            workspaceId={workspace.storageScopeId}
          />
        }
        themeMode={themeMode}
        unreadCount={notifications?.data.unreadCount ?? 0}
        workspace={workspace}
        workspaces={workspaceResult.data.workspaces}
      >
        {children}
      </AppShell>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
      const requestPath =
        (await headers()).get("x-nuriteo-request-path") ?? `/workspaces/${encodeURIComponent(workspaceId)}`;
      redirect(signInHref(requestPath));
    }

    const t = await getMessages();
    return (
      <EntryUnavailable
        description={t.errors.workspaceUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
        title={t.errors.workspaceUnavailableTitle}
      />
    );
  }
}
