import { listAdminOidcProviders } from "@/services/oidc/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { OidcProviderList } from "@/app/(admin)/admin/authentication/oidc/_components/provider-console.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.authenticationOidc.title };
}

export default async function OidcProvidersPage() {
  try {
    const providers = await listAdminOidcProviders(await createServerApiClient());
    return <OidcProviderList providers={providers.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.authenticationOidc;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/authentication/oidc"
      />
    );
  }
}
