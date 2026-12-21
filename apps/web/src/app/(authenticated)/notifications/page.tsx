import { listNotifications } from "@/services/notifications/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { NotificationCenter } from "@/app/(authenticated)/notifications/_components/notification-center.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.notifications.title };
}

export default async function NotificationsPage() {
  const t = await getMessages();
  try {
    const client = await createServerApiClient();
    const [active, archived] = await Promise.all([
      listNotifications(client, { limit: 25 }),
      listNotifications(client, { archived: true, limit: 25 })
    ]);
    return (
      <NotificationCenter
        initialActive={active.data}
        initialArchived={archived.data}
      />
    );
  } catch (error) {
    return (
      <EntryUnavailable
        title={t.accountPages.notifications.loadFailedTitle}
        description={t.accountPages.notifications.loadFailedDescription}
        reference={safeRequestReference(error)}
        retryHref="/notifications"
      />
    );
  }
}
