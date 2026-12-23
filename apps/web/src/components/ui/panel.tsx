"use client";

import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

const panelStyles = tv({
  slots: {
    root: "min-w-0 overflow-hidden rounded-xl border border-border bg-surface",
    header: "flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-5 pt-5 max-[48rem]:px-4 max-[48rem]:pt-4",
    copy: "grid min-w-0 gap-0.5",
    title: "m-0 text-base font-semibold text-foreground",
    description: "m-0 max-w-2xl text-sm text-muted-foreground text-pretty",
    actions: "flex shrink-0 flex-wrap items-center gap-2",
    body: "grid min-w-0 gap-5 p-5 max-[48rem]:p-4",
    footer:
      "flex flex-wrap items-center justify-between gap-3 border-t border-border bg-subtle px-5 py-3 text-sm text-muted-foreground max-[48rem]:px-4"
  },
  variants: {
    flush: {
      true: { header: "border-b border-border pb-4 max-[48rem]:pb-4", body: "block p-0 max-[48rem]:p-0" },
      false: {}
    },
    tone: { default: {}, danger: { root: "border-danger/40", title: "text-danger" } }
  },
  defaultVariants: { flush: false, tone: "default" }
});

interface PanelProps {
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly description?: ReactNode;
  /** Removes body padding so rows, tables, and empty states reach the edge and own their padding. */
  readonly flush?: boolean;
  readonly footer?: ReactNode;
  readonly title?: string;
  readonly tone?: "danger" | "default";
}

function Panel({ actions, children, description, flush, footer, title, tone }: PanelProps) {
  const styles = panelStyles({ flush, tone });
  return (
    <section aria-label={title} data-slot="panel" className={styles.root()}>
      {title !== undefined && (
        <header className={styles.header()}>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>{title}</h2>
            {description === undefined ? null : <p className={styles.description()}>{description}</p>}
          </div>
          {actions === undefined ? null : <div className={styles.actions()}>{actions}</div>}
        </header>
      )}
      <div className={styles.body()}>{children}</div>
      {footer === undefined ? null : <footer className={styles.footer()}>{footer}</footer>}
    </section>
  );
}

export { Panel };
