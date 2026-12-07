import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { Page } from "#src/components/ui/page.tsx";

export default function ExamplesLoading() {
  const styles = examplesStyles();
  return (
    <Page aria-busy="true">
      <span className="sr-only" aria-live="polite">공개 예제를 불러오는 중</span>
      <div className={styles.loadingLine({ className: styles.loadingTitle() })} aria-hidden="true" />
      <div className={styles.grid()} aria-hidden="true">
        <div className={styles.loadingCard()} />
        <div className={styles.loadingCard()} />
        <div className={styles.loadingCard()} />
      </div>
    </Page>
  );
}
