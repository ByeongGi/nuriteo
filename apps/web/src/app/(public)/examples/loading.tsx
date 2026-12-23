import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function ExamplesLoading() {
  const t = await getMessages();
  const styles = examplesStyles();
  return (
    <Page aria-busy="true">
      <span className="sr-only" aria-live="polite">
        {t.publicPages.examples.loadingList}
      </span>
      <div className={styles.loadingLine({ className: styles.loadingTitle() })} aria-hidden="true" />
      <div className={styles.grid()} aria-hidden="true">
        <div className={styles.loadingCard()} />
        <div className={styles.loadingCard()} />
        <div className={styles.loadingCard()} />
      </div>
    </Page>
  );
}
