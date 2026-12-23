import { tv } from "tailwind-variants";

import { getMessages } from "#src/i18n/server.ts";

const accountLoadingStyles = tv({
  slots: {
    root: "grid gap-6",
    title: "h-6 w-32 animate-pulse rounded-md bg-active motion-reduce:animate-none",
    panel: "h-44 animate-pulse rounded-xl border border-border bg-surface motion-reduce:animate-none"
  }
});

export default async function AccountLoading() {
  const styles = accountLoadingStyles();
  const t = await getMessages();
  return (
    <div className={styles.root()} aria-busy="true">
      <span className="sr-only" aria-live="polite">
        {t.account.loading}
      </span>
      <span className={styles.title()} aria-hidden="true" />
      <span className={styles.panel()} aria-hidden="true" />
    </div>
  );
}
