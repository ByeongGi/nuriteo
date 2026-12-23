import { listEmailDeliveries } from "@/services/email/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { EmailDeliveryConsole } from "@/app/(admin)/admin/operations/email-deliveries/_components/email-delivery-console.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.operationsEmailDeliveries.title };
}

export default async function EmailDeliveriesPage() {
  try {
    const deliveries = await listEmailDeliveries(await createServerApiClient(), { state: "dead_letter", limit: 25 });
    return <EmailDeliveryConsole initial={deliveries.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.operationsEmailDeliveries;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/operations/email-deliveries"
      />
    );
  }
}
