import { getAdminOperations } from "@/services/admin/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { OperationsDashboard } from "@/app/(admin)/admin/operations/_components/operations-dashboard.tsx";

export const metadata: Metadata = { title: "운영 현황" };

export default async function AdminOperationsPage() {
  try {
    const client = await createServerApiClient();
    const operations = await getAdminOperations(client);
    return <OperationsDashboard operations={operations.data} />;
  } catch (error) {
    return (
      <EntryUnavailable
        title="운영 상태를 일시적으로 불러올 수 없습니다"
        description="서버가 응답하지 않았습니다. 잠시 뒤 다시 시도하고, 계속되면 서버 로그를 확인하세요."
        reference={safeRequestReference(error)}
        retryHref="/admin/operations"
      />
    );
  }
}
