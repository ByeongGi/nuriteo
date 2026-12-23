import { getMfaPolicy } from "@/services/mfa/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { MfaPolicyEditor } from "#src/app/(admin)/admin/_components/mfa-policy-editor.tsx";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.authenticationMfa.title };
}

export default async function AdminMfaPolicyPage() {
  try {
    const policy = await getMfaPolicy(await createServerApiClient());
    return <MfaPolicyEditor key={policy.data.version} initial={policy.data} view="policy" />;
  } catch (error) {
    const copy = (await getMessages()).admin.pages.authenticationMfa;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/authentication/mfa"
      />
    );
  }
}
