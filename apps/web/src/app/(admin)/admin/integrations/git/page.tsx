import { listGitProvidersForAdmin } from "@/services/git-providers/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { GitProviderList } from "@/app/(admin)/admin/integrations/git/_components/provider-console.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.integrationsGit.title };
}

export default async function GitProvidersPage() {
  try {
    const providers = await listGitProvidersForAdmin(await createServerApiClient());
    return <GitProviderList providers={providers.data} />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.integrationsGit;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/integrations/git"
      />
    );
  }
}
