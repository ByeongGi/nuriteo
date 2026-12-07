import { listPublicPublishedExamples } from "@/services/published-examples/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createPublicServerApiClient } from "#src/lib/api/public-server-client.ts";
import { PublicExamplesScreen } from "#src/app/(public)/examples/_components/public-examples-screen.tsx";

export const metadata: Metadata = {
  description: "공개된 예제를 둘러보고 내 워크스페이스로 복제하세요.",
  title: "공개 예제"
};

export default async function ExamplesPage() {
  try {
    const result = await listPublicPublishedExamples(createPublicServerApiClient(), { limit: 100 });
    return <PublicExamplesScreen examples={result.data.items} />;
  } catch (error) {
    return (
      <EntryUnavailable
        description="서버가 잠시 응답하지 않습니다. 공개된 예제는 그대로 있습니다. 잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/examples"
        title="공개 예제를 불러오지 못했습니다"
      />
    );
  }
}
