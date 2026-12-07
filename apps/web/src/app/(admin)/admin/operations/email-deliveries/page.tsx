import { listEmailDeliveries } from "@/services/email/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { EmailDeliveryConsole } from "@/app/(admin)/admin/operations/email-deliveries/_components/email-delivery-console.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "이메일 전송" };

export default async function EmailDeliveriesPage() {
  try {
    const deliveries = await listEmailDeliveries(await createServerApiClient(), { state: "dead_letter", limit: 25 });
    return <EmailDeliveryConsole initial={deliveries.data} />;
  } catch (error) {
    return <EntryUnavailable title="이메일 전송 내역을 불러올 수 없습니다" description="다시 보내거나 취소한 이메일은 없습니다. 잠시 뒤 다시 시도하세요." reference={safeRequestReference(error)} retryHref="/admin/operations/email-deliveries" />;
  }
}
