import { getMfaStatus } from "@/services/mfa/api.ts";
import { listNotifications } from "@/services/notifications/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";
import type {
  Workspace
} from "@nuriteo/api-client";

import { cookies, headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { Suspense } from "react";
import type { ReactNode } from "react";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import {
  isExplicitlySignedOut,
  safeRequestReference
} from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";
import { parseThemeMode, THEME_COOKIE_NAME } from "#src/lib/theme.ts";
import { AppShell, AppShellLoading } from "#src/app/_components/app-shell.tsx";
import { AuthenticatedNavigation } from "@/app/(authenticated)/_components/authenticated-navigation.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";

export default async function AuthenticatedLayout({
  children
}: Readonly<{ children: ReactNode }>) {
  const t = await getMessages();
  return (
    <Suspense fallback={<AppShellLoading label={t.shell.loadingWorkspaces} />}>
      <AuthenticatedSessionBoundary>{children}</AuthenticatedSessionBoundary>
    </Suspense>
  );
}

async function AuthenticatedSessionBoundary({ children }: Readonly<{ children: ReactNode }>) {
  const requestPath = (await headers()).get("x-nuriteo-request-path") ?? "/workspaces";
  let current: Awaited<ReturnType<typeof getCurrentUser>>;
  let mfa: Awaited<ReturnType<typeof getMfaStatus>>;
  let workspaces: readonly Workspace[];
  let notifications: Awaited<ReturnType<typeof listNotifications>> | undefined;
  let maintenance: { readonly readOnly: boolean; readonly phase: string } | undefined;
  try {
    const client = await createServerApiClient();
    const workspaceRequest = getCurrentWorkspaces(client);
    workspaceRequest.catch(() => undefined);
    const notificationRequest = listNotifications(client, { limit: 1 }).catch(() => undefined);
    const maintenanceRequest = client
      .get<{ readonly readOnly: boolean; readonly phase: string }>("/maintenance")
      .then((response) => response.data)
      .catch(() => undefined);
    [current, mfa] = await Promise.all([getCurrentUser(client), getMfaStatus(client)]);
    // A restricted Session is refused by every other endpoint, so leave before awaiting them.
    if (mfa.data.restricted) redirect("/mfa");
    const [workspaceResult, notificationResult, maintenanceResult] = await Promise.all([
      workspaceRequest,
      notificationRequest,
      maintenanceRequest
    ]);
    workspaces = workspaceResult.data.workspaces;
    notifications = notificationResult;
    maintenance = maintenanceResult;
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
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

  const cookieStore = await cookies();
  const themeMode = parseThemeMode(cookieStore.get(THEME_COOKIE_NAME)?.value);
  const unreadCount = notifications?.data.unreadCount ?? 0;
  return (
    <AppShell
      area="home"
      displayName={current.data.user.display_name}
      email={current.data.user.email}
      isInstanceAdmin={current.data.user.is_instance_admin}
      maintenanceReadOnly={maintenance?.readOnly}
      navigation={<AuthenticatedNavigation />}
      themeMode={themeMode}
      unreadCount={unreadCount}
      workspaces={workspaces}
    >
      {children}
    </AppShell>
  );
}
