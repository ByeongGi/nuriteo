import { getNotificationPreferences } from "@/services/notifications/api.ts";

import type { Metadata } from "next";

import { NotificationPreferencesForm } from "@/app/(authenticated)/account/notifications/_components/notification-preferences-form.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "알림 설정" };

export default async function AccountNotificationsPage() {
  try {
    const preferences = await getNotificationPreferences(await createServerApiClient());
    return <NotificationPreferencesForm initialPreferences={preferences.data} />;
  } catch (error) {
    return (
      <EntryUnavailable
        embedded
        title="알림 설정을 불러오지 못했습니다"
        description="받기로 한 알림은 그대로입니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/account/notifications"
      />
    );
  }
}
