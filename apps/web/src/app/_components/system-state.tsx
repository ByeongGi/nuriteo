"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { ProductBrand } from "#src/app/_components/product-entry-shell.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface SystemStateProps {
  readonly actions: ReactNode;
  readonly alert?: boolean;
  readonly description: ReactNode;
  /** Renders a section with an h2 for screens whose layout already owns the main landmark and h1. */
  readonly embedded?: boolean;
  readonly reference?: string | undefined;
  readonly title: string;
}

const stateStyles = tv({
  slots: {
    page: "grid min-h-dvh content-center justify-items-center gap-8 bg-background px-4 py-10 text-foreground outline-none in-data-[slot=app-shell]:min-h-[80vh] [[data-slot=site-header]~&]:min-h-[70vh]",
    body: "grid w-full max-w-[32rem] justify-items-center gap-3 text-center",
    title: "m-0 text-xl font-semibold tracking-[-0.02em] text-balance [word-break:keep-all]",
    description: "m-0 text-sm leading-relaxed text-muted-foreground text-pretty [word-break:keep-all]",
    actions: "mt-3 flex flex-wrap items-center justify-center gap-2",
    reference:
      "m-0 mt-3 text-xs text-subtle-foreground [&_code]:select-all [&_code]:font-mono [&_code]:[overflow-wrap:anywhere]"
  },
  variants: {
    embedded: {
      true: {
        page: "min-h-0 rounded-xl border border-border bg-surface px-6 py-14 in-data-[slot=app-shell]:min-h-0",
        title: "text-lg"
      },
      false: {}
    }
  },
  defaultVariants: { embedded: false }
});

export function SystemState({
  actions,
  alert = false,
  description,
  embedded = false,
  reference,
  title
}: SystemStateProps) {
  const styles = stateStyles({ embedded });
  const t = useMessages();
  const Title = embedded ? "h2" : "h1";
  const body = (
    <div className={styles.body()} role={alert ? "alert" : undefined}>
      <Title className={styles.title()}>{title}</Title>
      <p className={styles.description()}>{description}</p>
      <div className={styles.actions()}>{actions}</div>
      {reference ? (
        <p className={styles.reference()}>
          {t.errors.referenceForAdmin} <code>{reference}</code>
        </p>
      ) : null}
    </div>
  );
  if (embedded) return <section className={styles.page()}>{body}</section>;
  return (
    <main id="main-content" className={styles.page()} tabIndex={-1}>
      <ProductBrand />
      {body}
    </main>
  );
}

export function NotFoundState({ homeHref = "/", homeLabel }: Readonly<{ homeHref?: string; homeLabel?: string }>) {
  const t = useMessages();
  return (
    <SystemState
      actions={
        <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href={homeHref}>
          {homeLabel ?? t.errors.goHome}
        </Link>
      }
      description={t.errors.notFoundDescription}
      title={t.errors.notFoundTitle}
    />
  );
}
