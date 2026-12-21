import { ApiError } from "@/services/http/api.ts";
import { getPublicPublishedExample } from "@/services/published-examples/api.ts";

import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { publicIdPathSegment } from "#src/lib/published-example-path.ts";
import { ReadOnlyExampleShell } from "#src/app/(public)/examples/_components/read-only-example-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).publicPages.examples.metadataTitle };
}

interface Props {
  readonly params: Promise<{ readonly publicId: string }>;
}

export default async function ExampleDetailPage({ params }: Props) {
  const { publicId } = await params;
  if (publicIdPathSegment(publicId) === undefined) notFound();
  try {
    const { data: example } = await getPublicPublishedExample(createPublicServerApiClient(), { publicId });
    return <ReadOnlyExampleShell example={example} previewConfiguration={previewOriginConfiguration()} />;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    const e = (await getMessages()).publicPages.examples;
    return (
      <EntryUnavailable
        description={e.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={`/examples/${encodeURIComponent(publicId)}`}
        title={e.unavailableTitle}
      />
    );
  }
}
