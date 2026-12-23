import { getAdminBackups } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { BackupPolicyForm } from "@/app/(admin)/admin/operations/backups/_components/backup-policy-form.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsBackupsPolicy.title };
}

export default async function BackupPolicyPage() {
  try {
    const backups = await getAdminBackups(await createServerApiClient());
    return <BackupPolicyForm initial={backups.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsBackupsPolicy;
    return (
      <EntryUnavailable
        embedded
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/backups/policy"
      />
    );
  }
}
