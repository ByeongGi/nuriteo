import type { PublicPublishedExample, Workspace } from "@nuriteo/api-client";

import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { EmbedCodeDialog } from "#src/embed/_components/embed-code-dialog.tsx";
import { ForkExampleForm } from "#src/app/(public)/examples/_components/fork-example-form.tsx";
import { PublishedExamplePreview } from "#src/app/(public)/examples/_components/published-example-preview.tsx";
import { formatPublishedDate } from "#src/app/(public)/examples/_utils/format-published-date.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import type { PreviewOriginConfiguration } from "#src/runtime/preview-origin-contract.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { getLocale, getMessages } from "#src/i18n/server.ts";

export interface ReadOnlyExampleShellProps {
  readonly example: PublicPublishedExample;
  readonly initialForkWorkspaces?: readonly Workspace[] | undefined;
  readonly previewConfiguration: PreviewOriginConfiguration;
}

export async function ReadOnlyExampleShell({
  example,
  initialForkWorkspaces,
  previewConfiguration
}: ReadOnlyExampleShellProps) {
  const e = (await getMessages()).publicPages.examples;
  const embedEntry = (await getMessages()).embed.entry;
  const locale = await getLocale();
  const bundleHref = `/api/v1/published-examples/${example.publicId}/versions/${example.versionNumber}/content`;
  const styles = examplesStyles();
  return (
    <Page>
      <PageHeader
        back={{ href: "/examples", label: e.title }}
        title={example.name}
        description={formatMessage(e.detailDescription, {
          date: formatPublishedDate(example.publishedAt, locale),
          version: example.versionNumber
        })}
      />
      <div className={styles.layout()}>
        <PublishedExamplePreview example={example} previewConfiguration={previewConfiguration} />
        <div className={styles.side()}>
          <Panel title={e.forkTitle} description={e.forkDescription}>
            <ForkExampleForm example={example} initialWorkspaces={initialForkWorkspaces} />
          </Panel>
          <Panel
            title={e.downloadTitle}
            description={formatMessage(e.downloadDescription, { version: example.versionNumber })}
          >
            <a
              className={buttonVariants({ className: styles.download() })}
              download="nuriteo-published-example.tar"
              href={bundleHref}
            >
              {e.download}
            </a>
          </Panel>
          <Panel title={embedEntry.examplePanelTitle} description={embedEntry.examplePanelDescription}>
            <EmbedCodeDialog
              audience="public"
              source={{ example: example.publicId }}
              title={example.name}
              triggerClassName={styles.download()}
              triggerLabel={embedEntry.embedCodeCreate}
            />
          </Panel>
        </div>
      </div>
    </Page>
  );
}
