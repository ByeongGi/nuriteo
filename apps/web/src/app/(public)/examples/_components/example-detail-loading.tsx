import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { Page } from "#src/components/ui/page.tsx";

export function ExampleDetailLoading() {
  const styles = examplesStyles();
  return (
    <Page aria-busy="true">
      <span className="sr-only" aria-live="polite">예제를 불러오는 중</span>
      <div className={styles.loadingLine({ className: styles.loadingTitle() })} aria-hidden="true" />
      <div className={styles.loadingLine()} aria-hidden="true" />
      <div className={styles.loadingCard({ className: "h-96" })} aria-hidden="true" />
    </Page>
  );
}
