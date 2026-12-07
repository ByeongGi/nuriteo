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

export const metadata: Metadata = { title: "공개 예제" };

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
    return (
      <EntryUnavailable
        description="서버가 잠시 응답하지 않습니다. 예제는 그대로 있습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref={`/examples/${encodeURIComponent(publicId)}/versions/${encodeURIComponent(rawVersionNumber)}`}
        title="예제를 불러오지 못했습니다"
      />
    );
  }
}
