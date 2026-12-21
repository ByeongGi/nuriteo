import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { AiSettingsConsole } from "@/app/(admin)/admin/integrations/ai/_components/ai-settings-console.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getAiSettings } from "@/services/ai/api.ts";

export const metadata: Metadata = { title: "AI 어시스턴트" };

export default async function AiSettingsPage() {
  try {
    const settings = await getAiSettings(await createServerApiClient());
    return <AiSettingsConsole initialSettings={settings.data} />;
  } catch (error) {
    return <EntryUnavailable title="AI 설정을 일시적으로 불러올 수 없습니다" description="저장된 설정과 API 키는 바뀌지 않았습니다." reference={safeRequestReference(error)} retryHref="/admin/integrations/ai" />;
  }
}
