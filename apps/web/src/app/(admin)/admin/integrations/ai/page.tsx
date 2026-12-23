import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { AiSettingsConsole } from "@/app/(admin)/admin/integrations/ai/_components/ai-settings-console.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getAiSettings } from "@/services/ai/api.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).ai.admin.metadataTitle };
}

export default async function AiSettingsPage() {
  try {
    const settings = await getAiSettings(await createServerApiClient());
    return <AiSettingsConsole initialSettings={settings.data} />;
  } catch (error) {
    const copy = (await getMessages()).ai.admin;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/integrations/ai"
      />
    );
  }
}
