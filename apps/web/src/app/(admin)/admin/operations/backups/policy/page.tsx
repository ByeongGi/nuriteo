import { getAdminBackups } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupPolicyForm } from "@/app/(admin)/admin/operations/backups/_components/backup-policy-form.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "자동 백업 설정" };

export default async function BackupPolicyPage() {
  try {
    const backups = await getAdminBackups(await createServerApiClient());
    return <BackupPolicyForm initial={backups.data} />;
  } catch (error) {
    return <EntryUnavailable embedded title="백업 설정을 불러올 수 없습니다" description="변경된 설정은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/backups/policy" />;
  }
}
