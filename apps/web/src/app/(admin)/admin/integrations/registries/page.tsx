import { listRegistries } from "@/services/registries/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { RegistryList } from "@/app/(admin)/admin/integrations/registries/_components/registry-console.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.integrationsRegistries.title };
}

export default async function RegistriesPage() {
  try {
    const configuration = await listRegistries(await createServerApiClient());
    return <RegistryList configuration={configuration.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.integrationsRegistries;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/integrations/registries"
      />
    );
  }
}
