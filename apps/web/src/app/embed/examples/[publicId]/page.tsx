import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { renderEmbedExample } from "@/app/embed/_utils/load-embed-example.tsx";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { publicIdPathSegment } from "#src/lib/published-example-path.ts";
import { getPublicPublishedExample } from "@/services/published-examples/api.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).embed.pages.exampleTitle };
}

interface Props {
  readonly params: Promise<{ readonly publicId: string }>;
}

export default async function EmbedExamplePage({ params }: Props) {
  const { publicId } = await params;
  if (publicIdPathSegment(publicId) === undefined) notFound();
  return renderEmbedExample(
    async () => (await getPublicPublishedExample(createPublicServerApiClient(), { publicId })).data,
    `/examples/${encodeURIComponent(publicId)}`
  );
}
