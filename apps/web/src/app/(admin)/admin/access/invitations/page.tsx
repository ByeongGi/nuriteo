import { listActivationInvitations } from "@/services/activation/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { ActivationInvitations } from "@/app/(admin)/admin/access/invitations/_components/activation-invitations.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.accessInvitations.title };
}

export default async function ActivationInvitationsPage() {
  try {
    const invitations = await listActivationInvitations(await createServerApiClient(), { limit: 25 });
    return <ActivationInvitations initial={invitations.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.accessInvitations;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/access/invitations"
      />
    );
  }
}
