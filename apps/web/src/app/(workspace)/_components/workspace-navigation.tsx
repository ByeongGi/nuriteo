"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationItem } from "#src/app/_components/app-navigation.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

export function workspaceNavigationItems(
  workspaceId: string,
  organization: boolean,
  t: Messages
): readonly AppNavigationItem[] {
  const base = `/workspaces/${encodeURIComponent(workspaceId)}`;
  return [
    { href: base, icon: "projects", label: t.workspaceNavigation.projects },
    ...(organization
      ? [
          { href: `${base}/members`, icon: "members" as const, label: t.workspaceNavigation.members },
          { href: `${base}/teams`, icon: "teams" as const, label: t.workspaceNavigation.teams }
        ]
      : []),
    { href: `${base}/settings`, icon: "settings", label: t.workspaceNavigation.settings }
  ];
}

export function WorkspaceNavigation({
  organization,
  workspaceId
}: Readonly<{
  organization: boolean;
  workspaceId: string;
}>) {
  const t = useMessages();
  return (
    <AppNavigation
      label={t.workspaceNavigation.label}
      sections={[{ items: workspaceNavigationItems(workspaceId, organization, t) }]}
    />
  );
}
