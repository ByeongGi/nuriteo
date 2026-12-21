import { getNotificationPreferences } from "@/services/notifications/api.ts";

import type { Metadata } from "next";

import { NotificationPreferencesForm } from "@/app/(authenticated)/account/notifications/_components/notification-preferences-form.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).account.notificationsMetadataTitle };
}

export default async function AccountNotificationsPage() {
  try {
    const preferences = await getNotificationPreferences(await createServerApiClient());
    return <NotificationPreferencesForm initialPreferences={preferences.data} />;
  } catch (error) {
    const t = await getMessages();
    return (
      <EntryUnavailable
        embedded
        title={t.account.notificationsUnavailableTitle}
        description={t.account.notificationsUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/account/notifications"
      />
    );
  }
}
