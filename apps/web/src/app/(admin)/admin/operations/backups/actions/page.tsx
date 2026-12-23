import { getAdminBackups } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupActions } from "@/app/(admin)/admin/operations/backups/_components/backup-actions.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsBackupsActions.title };
}

export default async function BackupActionsPage() {
  try {
    const backups = await getAdminBackups(await createServerApiClient());
    return <BackupActions initial={backups.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsBackupsActions;
    return (
      <EntryUnavailable
        embedded
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/backups/actions"
      />
    );
  }
}
