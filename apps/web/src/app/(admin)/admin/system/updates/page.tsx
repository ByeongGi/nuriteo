import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { UpdateReadinessConsole } from "@/app/(admin)/admin/system/updates/_components/update-readiness-console.tsx";
import { getAdminUpdateReadiness } from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "버전 관리" };

export default async function AdminUpdatesPage() {
  try {
    const readiness = await getAdminUpdateReadiness(await createServerApiClient());
    return <UpdateReadinessConsole readiness={readiness} />;
  } catch (error) {
    return <EntryUnavailable embedded title="업데이트 준비 상태를 불러올 수 없습니다" description="승인되거나 시작된 업데이트는 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/system/updates" />;
  }
}
