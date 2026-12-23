import type { PublicPublishedExample } from "@nuriteo/api-client";
import Link from "next/link";

import { ExamplesGallery } from "#src/app/(public)/examples/_components/examples-gallery.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { getMessages } from "#src/i18n/server.ts";

export interface PublicExamplesScreenProps {
  readonly examples: readonly PublicPublishedExample[];
}

export async function PublicExamplesScreen({ examples }: PublicExamplesScreenProps) {
  const e = (await getMessages()).publicPages.examples;
  return (
    <Page>
      <PageHeader title={e.title} description={e.description} />
      {examples.length === 0 ? (
        <Panel flush>
          <EmptyState
            title={e.emptyTitle}
            action={
              <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/workspaces">
                {e.goToMyWorkspaces}
              </Link>
            }
          >
            {e.emptyDescription}
          </EmptyState>
        </Panel>
      ) : (
        <ExamplesGallery examples={examples} />
      )}
    </Page>
  );
}
