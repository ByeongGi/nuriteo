import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export async function ExampleDetailLoading() {
  const t = await getMessages();
  const styles = examplesStyles();
  return (
    <Page aria-busy="true">
      <span className="sr-only" aria-live="polite">
        {t.publicPages.examples.loadingDetail}
      </span>
      <div className={styles.loadingLine({ className: styles.loadingTitle() })} aria-hidden="true" />
      <div className={styles.loadingLine()} aria-hidden="true" />
      <div className={styles.loadingCard({ className: "h-96" })} aria-hidden="true" />
    </Page>
  );
}
