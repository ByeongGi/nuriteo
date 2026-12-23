import { previewAdminPolicyCleanup } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { StorageCleanupPreview } from "@/app/(admin)/admin/operations/storage-cleanup/_components/cleanup-preview.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsStorageCleanup.title };
}

export default async function StorageCleanupPage() {
  try {
    const preview = await previewAdminPolicyCleanup(await createServerApiClient());
    return <StorageCleanupPreview initial={preview.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsStorageCleanup;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/storage-cleanup"
      />
    );
  }
}
