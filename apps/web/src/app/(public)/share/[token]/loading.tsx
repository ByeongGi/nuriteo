import { examplesStyles } from "#src/app/(public)/examples/_components/examples.styles.ts";
import { Page } from "#src/components/ui/page.tsx";

export default function SharedProjectLoading() {
  const styles = examplesStyles();
  return (
    <Page aria-busy="true">
      <span className="sr-only" aria-live="polite">공유된 프로젝트를 불러오는 중</span>
      <div className={styles.loadingLine({ className: styles.loadingTitle() })} aria-hidden="true" />
      <div className={styles.loadingCard()} aria-hidden="true" />
    </Page>
  );
}
