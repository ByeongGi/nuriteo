import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { UpdateReadinessConsole } from "@/app/(admin)/admin/system/updates/_components/update-readiness-console.tsx";
import { getAdminUpdateReadiness } from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.systemUpdates.title };
}

export default async function AdminUpdatesPage() {
  try {
    const readiness = await getAdminUpdateReadiness(await createServerApiClient());
    return <UpdateReadinessConsole readiness={readiness} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.systemUpdates;
    return (
      <EntryUnavailable
        embedded
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/system/updates"
      />
    );
  }
}
