import { getAdminBackups, listAdminBackupOperations } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupOverview } from "@/app/(admin)/admin/operations/backups/_components/backup-overview.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsBackups.title };
}

export default async function AdminBackupsPage() {
  try {
    const client = await createServerApiClient();
    const [backups, operations] = await Promise.all([
      getAdminBackups(client),
      listAdminBackupOperations(client, { limit: 25 })
    ]);
    return <BackupOverview initial={backups.data} initialOperations={operations.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsBackups;
    return (
      <EntryUnavailable
        embedded
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/backups"
      />
    );
  }
}
