import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MaintenanceConsole } from "@/app/(admin)/admin/operations/maintenance/_components/maintenance-console.tsx";
import { getAdminMaintenanceStatus } from "@/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "점검 모드" };

export default async function AdminMaintenancePage() {
  try {
    return <MaintenanceConsole initial={await getAdminMaintenanceStatus(await createServerApiClient())} />;
  } catch (error) {
    return <EntryUnavailable title="점검 모드 상태를 불러올 수 없습니다" description="변경된 내용은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/maintenance" />;
  }
}
