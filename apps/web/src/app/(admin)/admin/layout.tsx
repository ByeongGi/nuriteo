import { getMfaStatus } from "@/services/mfa/api.ts";
import { listNotifications } from "@/services/notifications/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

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
import { parseThemeMode, THEME_COOKIE_NAME } from "#src/lib/theme.ts";
import { AdminAccessRequired } from "#src/app/(admin)/admin/_components/admin-access-required.tsx";
import { AppShell, AppShellLoading } from "#src/app/_components/app-shell.tsx";
import { AdminNavigation } from "@/app/(admin)/admin/_components/admin-navigation.tsx";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { getMessages } from "#src/i18n/server.ts";

export default async function AdminLayout({ children }: Readonly<{ children: ReactNode }>) {
  const t = await getMessages();
  return (
    <Suspense fallback={<AppShellLoading label={t.admin.shell.loadingArea} />}>
      <AdminSessionBoundary>{children}</AdminSessionBoundary>
    </Suspense>
  );
}

async function AdminSessionBoundary({ children }: Readonly<{ children: ReactNode }>) {
  try {
    const client = await createServerApiClient();
    const [current, mfa, notifications, workspaces] = await Promise.all([
      getCurrentUser(client),
      getMfaStatus(client),
      listNotifications(client, { limit: 1 }).catch(() => undefined),
      getCurrentWorkspaces(client).catch(() => undefined)
    ]);

    const t = await getMessages();
    if (mfa.data.restricted) redirect("/mfa");
    if (!current.data.user.is_instance_admin) {
      return (
        <AdminAccessRequired description={t.admin.shell.adminOnly} />
      );
    }

    const cookieStore = await cookies();
    const themeMode = parseThemeMode(cookieStore.get(THEME_COOKIE_NAME)?.value);

    return (
      <AppShell
        area="admin"
        displayName={current.data.user.display_name}
        email={current.data.user.email}
        isInstanceAdmin
        navigation={<AdminNavigation />}
        themeMode={themeMode}
        unreadCount={notifications?.data.unreadCount ?? 0}
        workspaces={workspaces?.data.workspaces ?? []}
      >
        {children}
      </AppShell>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
      const requestPath = (await headers()).get("x-nuriteo-request-path") ?? "/admin";
      redirect(signInHref(requestPath));
    }

    const copy = (await getMessages()).admin.shell;
    return (
      <EntryUnavailable
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin"
        title={copy.unavailableTitle}
      />
    );
  }
}
