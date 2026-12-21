import { getAdminOperations } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { OperationsDashboard } from "@/app/(admin)/admin/operations/_components/operations-dashboard.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operations.title };
}

export default async function AdminOperationsPage() {
  try {
    const client = await createServerApiClient();
    const operations = await getAdminOperations(client);
    return <OperationsDashboard operations={operations.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operations;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations"
      />
    );
  }
}
