import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MaintenanceConsole } from "@/app/(admin)/admin/operations/maintenance/_components/maintenance-console.tsx";
import { getAdminMaintenanceStatus } from "@/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsMaintenance.title };
}

export default async function AdminMaintenancePage() {
  try {
    return <MaintenanceConsole initial={await getAdminMaintenanceStatus(await createServerApiClient())} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsMaintenance;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/maintenance"
      />
    );
  }
}
