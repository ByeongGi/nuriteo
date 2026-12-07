import {
  getAdminBackups,
  listAdminBackupOperations
} from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupOverview } from "@/app/(admin)/admin/operations/backups/_components/backup-overview.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "백업과 복구" };

export default async function AdminBackupsPage() {
  try {
    const client = await createServerApiClient();
    const [backups, operations] = await Promise.all([
      getAdminBackups(client),
      listAdminBackupOperations(client, { limit: 25 })
    ]);
    return <BackupOverview initial={backups.data} initialOperations={operations.data} />;
  } catch (error) {
    return <EntryUnavailable embedded title="백업 현황을 불러올 수 없습니다" description="백업과 설정은 그대로 유지됩니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/backups" />;
  }
}
