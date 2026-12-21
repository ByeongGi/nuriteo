"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationSection } from "#src/app/_components/app-navigation.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

/** Builds the admin sections with labels from the given locale's messages. */
export function adminNavigationSections(t: Pick<Messages, "admin">): readonly AppNavigationSection[] {
  const nav = t.admin.shell.navigation;
  return [
    {
      label: nav.operations,
      items: [
        { href: "/admin/operations", icon: "operations", label: nav.operationsOverview },
        { href: "/admin/operations/email-deliveries", icon: "email", label: nav.emailDeliveries },
        { href: "/admin/operations/maintenance", icon: "maintenance", label: nav.maintenance },
        { href: "/admin/operations/backups", icon: "backup", label: nav.backups }
      ]
    },
    {
      label: nav.access,
      items: [
        { href: "/admin/access/invitations", icon: "invitation", label: nav.invitations },
        { href: "/admin/access/mfa-reset", icon: "recovery", label: nav.mfaReset },
        { href: "/admin/authentication/mfa", icon: "mfa", label: nav.mfaPolicy },
        { href: "/admin/authentication/oidc", icon: "oidc", label: nav.oidc }
      ]
    },
    {
      label: nav.integrations,
      items: [
        { href: "/admin/integrations/git", icon: "git", label: nav.git },
        { href: "/admin/integrations/registries", icon: "registry", label: nav.registries },
        { href: "/admin/integrations/smtp/trust", icon: "smtp", label: nav.smtpTrust },
        { href: "/admin/integrations/ai", icon: "ai", label: nav.ai }
      ]
    },
    {
      label: nav.system,
      items: [
        { href: "/admin/system/audit-log", icon: "audit", label: nav.auditLog },
        { href: "/admin/system/updates", icon: "updates", label: nav.updates },
        { href: "/admin/system/settings", icon: "settings", label: nav.settings }
      ]
    }
  ];
}

export function AdminNavigation() {
  const t = useMessages();
  return <AppNavigation label={t.admin.shell.navigation.label} sections={adminNavigationSections(t)} />;
}
