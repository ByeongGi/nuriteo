"use client";

import Link from "next/link";
import type { ReactNode } from "react";

import { productEntryStyles } from "#src/app/_components/product-entry-shell.styles.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface ProductEntryShellProps {
  readonly children?: ReactNode;
  readonly description?: ReactNode;
  readonly footer?: ReactNode;
  readonly title: ReactNode;
  readonly titleId: string;
}

export function ProductBrand({ href = "/" }: Readonly<{ href?: string }>) {
  const styles = productEntryStyles();
  const t = useMessages();
  return (
    <Link aria-label={t.common.brandHome} className={styles.brand()} href={href}>
      <span aria-hidden="true" className={styles.brandMark()}>
        N
      </span>
      <span>NURITEO</span>
    </Link>
  );
}

/** One focused task before, or outside of, the signed-in application. */
export function ProductEntryShell({ children, description, footer, title, titleId }: ProductEntryShellProps) {
  const styles = productEntryStyles();
  return (
    <main id="main-content" className={styles.page()} tabIndex={-1}>
      <ProductBrand />
      <section className={styles.card()} aria-labelledby={titleId}>
        <header className={styles.header()}>
          <h1 className={styles.title()} id={titleId}>
            {title}
          </h1>
          {description === undefined ? null : <p className={styles.description()}>{description}</p>}
        </header>
        {children}
      </section>
      {footer === undefined ? null : <div className={styles.footer()}>{footer}</div>}
    </main>
  );
}

export function ProductEntryLoading({ label }: Readonly<{ label: string }>) {
  const styles = productEntryStyles();
  return (
    <main id="main-content" className={styles.page()} aria-busy="true" aria-live="polite">
      <p className="sr-only">{label}</p>
      <ProductBrand />
      <div className={styles.card()} aria-hidden="true">
        <div className={styles.loadingLine({ className: styles.loadingTitle() })} />
        <div className={styles.loadingLine({ className: styles.loadingBody() })} />
        <div className={styles.loadingLine({ className: styles.loadingControl() })} />
        <div className={styles.loadingLine({ className: styles.loadingControl() })} />
      </div>
    </main>
  );
}
