import { getAdminStatus, listAdminSettings } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { AdminSettings } from "@/app/(admin)/admin/system/settings/_components/admin-settings.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.systemSettings.title };
}

export default async function AdminSettingsPage({
  searchParams
}: {
  readonly searchParams: Promise<{ readonly category?: string | string[] }>;
}) {
  const { category } = await searchParams;
  try {
    const client = await createServerApiClient();
    const [settings, status] = await Promise.all([listAdminSettings(client), getAdminStatus(client)]);
    const reconciliationKey = settings.data.items.map((setting) => `${setting.key}:${setting.version}`).join("|");
    return (
      <AdminSettings
        initialCategory={typeof category === "string" ? category : undefined}
        key={reconciliationKey}
        settings={settings.data}
        status={status.data}
      />
    );
  } catch (error) {
    const copy = (await getMessages()).admin.pages.systemSettings;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/system/settings"
      />
    );
  }
}
