"use client";

import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const emptyStateStyles = tv({
  slots: {
    root: "grid justify-items-center gap-2 px-6 py-14 text-center",
    title: "m-0 text-base font-semibold text-foreground",
    description: "m-0 max-w-md text-sm text-muted-foreground",
    action: "mt-3 flex flex-wrap justify-center gap-2"
  }
});

function EmptyState({
  action,
  children,
  title
}: Readonly<{
  action?: ReactNode;
  children: ReactNode;
  title: string;
}>) {
  const styles = emptyStateStyles();
  return (
    <div data-slot="empty-state" className={styles.root()}>
      <p className={styles.title()}>{title}</p>
      <p className={styles.description()}>{children}</p>
      {action === undefined ? null : <div className={styles.action()}>{action}</div>}
    </div>
  );
}

export { EmptyState };
