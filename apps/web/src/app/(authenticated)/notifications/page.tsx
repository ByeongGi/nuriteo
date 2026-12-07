import { listNotifications } from "@/services/notifications/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { NotificationCenter } from "@/app/(authenticated)/notifications/_components/notification-center.tsx";

export const metadata: Metadata = { title: "알림" };

export default async function NotificationsPage() {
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
        title="알림을 불러오지 못했습니다"
        description="받은 알림은 그대로 보관되어 있습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/notifications"
      />
    );
  }
}
