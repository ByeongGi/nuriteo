"use client";

import type { IntegrationCaCollection } from "@nuriteo/api-client";
import Link from "next/link";

import { SmtpCertificates } from "#src/app/(admin)/admin/_components/integration-ca-console.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

interface SmtpTrustScreenProps {
  /** Undefined until a mail server is configured. */
  readonly collection: IntegrationCaCollection | undefined;
}

export function SmtpTrustScreen({ collection }: SmtpTrustScreenProps) {
  const t = useMessages();
  const copy = t.admin.integrations.smtp;
  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      {collection === undefined ? (
        <Panel flush>
          <EmptyState
            title={copy.setupFirst}
            action={
              <Link className={buttonVariants({ variant: "primary" })} href="/admin/system/settings">
                {copy.openSettings}
              </Link>
            }
          >
            {copy.setupBody}
          </EmptyState>
        </Panel>
      ) : (
        <PageForm>
          <Panel title={copy.private} description={certificateSummary(collection, t)}>
            <SmtpCertificates initialCollection={collection} />
          </Panel>
        </PageForm>
      )}
    </Page>
  );
}

function certificateSummary(collection: IntegrationCaCollection, t: Messages): string {
  const copy = t.admin.integrations.smtp;
  if (collection.items.some((item) => item.state === "active")) {
    return copy.customTrusted;
  }
  return copy.publicOnly;
}
