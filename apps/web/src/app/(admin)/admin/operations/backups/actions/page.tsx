import { getAdminBackups } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupActions } from "@/app/(admin)/admin/operations/backups/_components/backup-actions.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "백업 직접 실행" };

export default async function BackupActionsPage() {
  try {
    const backups = await getAdminBackups(await createServerApiClient());
    return <BackupActions initial={backups.data} />;
  } catch (error) {
    return <EntryUnavailable embedded title="백업 작업을 불러올 수 없습니다" description="실행된 작업은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/backups/actions" />;
  }
}
