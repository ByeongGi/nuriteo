import { ApiError } from "@/services/http/api.ts";
import { listIntegrationCas } from "@/services/integration-ca/api.ts";

import type { Metadata } from "next";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { SmtpTrustScreen } from "@/app/(admin)/admin/integrations/smtp/trust/_components/smtp-trust-screen.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.integrationsSmtpTrust.title };
}

export default async function SmtpTrustPage() {
  try {
    const collection = await listIntegrationCas(await createServerApiClient(), "smtp", "default");
    return <SmtpTrustScreen collection={collection.data} />;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return <SmtpTrustScreen collection={undefined} />;
    }
    const copy = (await getMessages()).admin.pages.integrationsSmtpTrust;
    return (
      <EntryUnavailable
        title={copy.unavailableTitle}
        description={copy.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/admin/integrations/smtp/trust"
      />
    );
  }
}
