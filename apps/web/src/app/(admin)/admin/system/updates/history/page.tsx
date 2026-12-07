import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { UpdateApprovalHistory } from "@/app/(admin)/admin/system/updates/_components/update-approval-history.tsx";
import { getAdminUpdateHistory } from "@/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "업데이트 승인 이력" };

export default async function UpdateApprovalHistoryPage() {
  try {
    const history = await getAdminUpdateHistory(await createServerApiClient(), { limit: 25 });
    return <UpdateApprovalHistory history={history} />;
  } catch (error) {
    return <EntryUnavailable embedded title="승인 이력을 불러올 수 없습니다" description="기록은 그대로 보관되어 있습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/system/updates/history" />;
  }
}
