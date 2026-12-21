import { listOidcIdentities } from "@/services/oidc/api.ts";

import type { Metadata } from "next";

import { IdentityConnections } from "@/app/(authenticated)/account/identities/_components/identity-connections.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).account.identitiesMetadataTitle };
}

export default async function AccountIdentitiesPage() {
  try {
    const identities = await listOidcIdentities(await createServerApiClient());
    return <IdentityConnections initialIdentities={identities.data} />;
  } catch (error) {
    const t = await getMessages();
    return (
      <EntryUnavailable
        embedded
        title={t.account.identitiesUnavailableTitle}
        description={t.account.identitiesUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/account/identities"
      />
    );
  }
}

