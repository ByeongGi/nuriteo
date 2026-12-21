import { ApiError } from "@/services/http/api.ts";
import { getPublicPublishedExampleVersion } from "@/services/published-examples/api.ts";

import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import {
  publicIdPathSegment,
  publicVersionPathSegment
} from "#src/lib/published-example-path.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { ReadOnlyExampleShell } from "#src/app/(public)/examples/_components/read-only-example-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).publicPages.examples.metadataTitle };
}

interface Props {
  readonly params: Promise<{
    readonly publicId: string;
    readonly versionNumber: string;
  }>;
}

export default async function FixedExampleVersionPage({ params }: Props) {
  const { publicId, versionNumber: rawVersionNumber } = await params;
  const versionNumber = publicVersionPathSegment(rawVersionNumber);
  if (publicIdPathSegment(publicId) === undefined || versionNumber === undefined) {
    notFound();
  }

  try {
    const { data: example } = await getPublicPublishedExampleVersion(
      createPublicServerApiClient(),
      { publicId, versionNumber }
    );
    return (
      <ReadOnlyExampleShell
        example={example}
        previewConfiguration={previewOriginConfiguration()}
      />
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    const e = (await getMessages()).publicPages.examples;
    return (
      <EntryUnavailable
        description={e.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={`/examples/${encodeURIComponent(publicId)}/versions/${encodeURIComponent(rawVersionNumber)}`}
        title={e.unavailableTitle}
      />
    );
  }
}
