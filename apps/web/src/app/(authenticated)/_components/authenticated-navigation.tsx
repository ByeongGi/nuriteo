"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationSection } from "#src/app/_components/app-navigation.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function AuthenticatedNavigation() {
  const t = useMessages();
  const sections: readonly AppNavigationSection[] = [
    {
      items: [
        { href: "/workspaces", icon: "home", label: t.shell.workspaces, matches: ["/workspaces", "/organizations"] },
        { href: "/account/security", icon: "account", label: t.shell.accountSettings, matches: ["/account"] }
      ]
    }
  ];
  return <AppNavigation label={t.shell.mainMenu} sections={sections} />;
}
