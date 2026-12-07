import {
  getAdminStatus,
  listAdminSettings
} from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { AdminSettings } from "@/app/(admin)/admin/system/settings/_components/admin-settings.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "인스턴스 설정" };

export default async function AdminSettingsPage({ searchParams }: { readonly searchParams: Promise<{ readonly category?: string | string[] }> }) {
  const { category } = await searchParams;
  try {
    const client = await createServerApiClient();
    const [settings, status] = await Promise.all([listAdminSettings(client), getAdminStatus(client)]);
    const reconciliationKey = settings.data.items.map((setting) => `${setting.key}:${setting.version}`).join("|");
    return <AdminSettings initialCategory={typeof category === "string" ? category : undefined} key={reconciliationKey} settings={settings.data} status={status.data} />;
  } catch (error) {
    return <EntryUnavailable title="인스턴스 설정을 불러올 수 없습니다" description="변경된 설정은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/system/settings" />;
  }
}
