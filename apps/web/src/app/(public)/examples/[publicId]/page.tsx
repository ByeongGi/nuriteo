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

export const metadata: Metadata = { title: "공개 예제" };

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
    return (
      <EntryUnavailable
        description="서버가 잠시 응답하지 않습니다. 예제는 그대로 있습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref={`/examples/${encodeURIComponent(publicId)}`}
        title="예제를 불러오지 못했습니다"
      />
    );
  }
}
