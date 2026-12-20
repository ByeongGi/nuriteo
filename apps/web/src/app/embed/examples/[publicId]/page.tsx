import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { renderEmbedExample } from "@/app/embed/_utils/load-embed-example.tsx";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { publicIdPathSegment } from "#src/lib/published-example-path.ts";
import { getPublicPublishedExample } from "@/services/published-examples/api.ts";

export const metadata: Metadata = { title: "공개 예제" };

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
