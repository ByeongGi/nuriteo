import { listPublicPublishedExamples } from "@/services/published-examples/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { PublicExamplesScreen } from "#src/app/(public)/examples/_components/public-examples-screen.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  const e = (await getMessages()).publicPages.examples;
  return { description: e.metadataDescription, title: e.metadataTitle };
}

export default async function ExamplesPage() {
  try {
    const result = await listPublicPublishedExamples(createPublicServerApiClient(), { limit: 100 });
    return <PublicExamplesScreen examples={result.data.items} />;
  } catch (error) {
    const e = (await getMessages()).publicPages.examples;
    return (
      <EntryUnavailable
        description={e.listUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/examples"
        title={e.listUnavailableTitle}
      />
    );
  }
}
