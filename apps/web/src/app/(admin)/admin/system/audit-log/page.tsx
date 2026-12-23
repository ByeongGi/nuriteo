import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { parseAuditEventCollection } from "@/app/(admin)/admin/system/audit-log/_utils/audit-log-model.ts";
import { AuditLogTable } from "@/app/(admin)/admin/system/audit-log/_components/audit-log-table.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.systemAuditLog.title };
}

export default async function AdminAuditLogPage() {
  try {
    const response = await (await createServerApiClient()).get<unknown>("/admin/audit-events?limit=25");
    return <AuditLogTable initialPage={parseAuditEventCollection(response.data)} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.systemAuditLog;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/system/audit-log"
      />
    );
  }
}
