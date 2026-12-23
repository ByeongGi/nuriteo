import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { UpdateApprovalHistory } from "@/app/(admin)/admin/system/updates/_components/update-approval-history.tsx";
import { getAdminUpdateHistory } from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.systemUpdatesHistory.title };
}

export default async function UpdateApprovalHistoryPage() {
  try {
    const history = await getAdminUpdateHistory(await createServerApiClient(), { limit: 25 });
    return <UpdateApprovalHistory history={history} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.systemUpdatesHistory;
    return (
      <EntryUnavailable
        embedded
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/system/updates/history"
      />
    );
  }
}
