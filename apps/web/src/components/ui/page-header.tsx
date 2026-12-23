"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const pageHeaderStyles = tv({
  slots: {
    root: "grid gap-2",
    back: "inline-flex min-h-8 max-[48rem]:min-h-10 w-fit items-center gap-1.5 rounded-sm text-sm font-medium text-muted-foreground no-underline hover:text-foreground",
    row: "flex flex-wrap items-start justify-between gap-x-6 gap-y-4",
    copy: "grid min-w-0 max-w-2xl gap-1",
    title: "m-0 break-words text-xl font-semibold tracking-[-0.02em] text-foreground",
    description: "m-0 text-sm text-muted-foreground text-pretty",
    actions: "flex shrink-0 flex-wrap items-center gap-2"
  }
});

interface PageHeaderProps {
  readonly actions?: ReactNode;
  readonly back?: { readonly href: string; readonly label: string } | undefined;
  readonly description?: ReactNode;
  readonly title: ReactNode;
}

function PageHeader({ actions, back, description, title }: PageHeaderProps) {
  const styles = pageHeaderStyles();
  return (
    <header data-slot="page-header" className={styles.root()}>
      {back === undefined ? null : (
        <Link className={styles.back()} href={back.href}>
          <span aria-hidden="true">←</span>
          {back.label}
        </Link>
      )}
      <div className={styles.row()}>
        <div className={styles.copy()}>
          <h1 className={styles.title()}>{title}</h1>
          {description === undefined ? null : <p className={styles.description()}>{description}</p>}
        </div>
        {actions === undefined ? null : <div className={styles.actions()}>{actions}</div>}
      </div>
    </header>
  );
}

export { PageHeader };
