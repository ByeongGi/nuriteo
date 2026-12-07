import { previewAdminPolicyCleanup } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { StorageCleanupPreview } from "@/app/(admin)/admin/operations/storage-cleanup/_components/cleanup-preview.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "저장 공간 정리" };

export default async function StorageCleanupPage() {
  try {
    const preview = await previewAdminPolicyCleanup(await createServerApiClient());
    return <StorageCleanupPreview initial={preview.data} />;
  } catch (error) {
    return <EntryUnavailable title="저장 공간 정리 상태를 불러올 수 없습니다" description="삭제된 파일은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/storage-cleanup" />;
  }
}
