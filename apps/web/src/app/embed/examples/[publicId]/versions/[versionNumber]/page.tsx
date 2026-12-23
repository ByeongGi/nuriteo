import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { renderEmbedExample } from "@/app/embed/_utils/load-embed-example.tsx";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { publicIdPathSegment, publicVersionPathSegment } from "#src/lib/published-example-path.ts";
import { getPublicPublishedExampleVersion } from "@/services/published-examples/api.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).embed.pages.exampleTitle };
}

interface Props {
  readonly params: Promise<{ readonly publicId: string; readonly versionNumber: string }>;
}

export default async function EmbedExampleVersionPage({ params }: Props) {
  const { publicId, versionNumber: rawVersionNumber } = await params;
  const versionNumber = publicVersionPathSegment(rawVersionNumber);
  if (publicIdPathSegment(publicId) === undefined || versionNumber === undefined) notFound();
  return renderEmbedExample(
    async () =>
      (await getPublicPublishedExampleVersion(createPublicServerApiClient(), { publicId, versionNumber })).data,
    `/examples/${encodeURIComponent(publicId)}/versions/${versionNumber}`
  );
}
