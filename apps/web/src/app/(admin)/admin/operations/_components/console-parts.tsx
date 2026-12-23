"use client";

import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import {
  CollapsibleContent,
  CollapsibleIndicator,
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger
} from "#src/components/ui/collapsible.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

const partStyles = tv({
  slots: {
    summary: "flex flex-wrap items-start justify-between gap-x-6 gap-y-4",
    summaryCopy: "grid min-w-0 flex-1 basis-72 justify-items-start gap-1.5",
    summaryTitle: "m-0 mt-1 text-lg font-semibold text-foreground text-pretty [word-break:keep-all]",
    summaryDescription: "m-0 max-w-2xl text-sm text-muted-foreground text-pretty [word-break:keep-all]",
    summaryActions:
      "flex shrink-0 flex-wrap items-center gap-2 max-[40rem]:w-full max-[40rem]:[&_[data-slot=button]]:flex-1",
    facts: "m-0 grid grid-cols-[repeat(auto-fit,minmax(15rem,1fr))] gap-x-6 gap-y-4 max-[40rem]:grid-cols-2",
    factLabel: "text-sm text-muted-foreground",
    factValue: "m-0 mt-0.5 text-base font-semibold text-foreground [overflow-wrap:anywhere]",
    rows: "m-0 list-none divide-y divide-border p-0",
    row: "flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-4 max-[48rem]:px-4",
    rowCopy: "grid min-w-0 flex-1 basis-64 gap-0.5",
    rowTitle: "flex flex-wrap items-center gap-2 text-sm font-medium text-foreground [overflow-wrap:anywhere]",
    rowDescription: "text-sm text-muted-foreground text-pretty [overflow-wrap:anywhere] [word-break:keep-all]",
    rowActions: "flex min-w-0 max-w-full flex-wrap items-center gap-2",
    recordRoot: "min-w-0 flex-1 basis-full rounded-none border-0 bg-transparent",
    recordLine: "flex flex-wrap items-center hover:bg-hover",
    recordTrigger:
      "w-auto min-w-0 flex-1 basis-72 rounded-none px-5 py-3.5 font-normal hover:bg-transparent focus-visible:ring-inset focus-visible:ring-offset-0 max-[48rem]:px-4",
    recordActions:
      "flex gap-2 pr-5 max-[48rem]:w-full max-[48rem]:px-4 max-[48rem]:pb-4 max-[48rem]:[&_[data-slot=button]]:flex-1",
    details: "m-0 grid gap-2.5",
    detail: "grid grid-cols-[12rem_minmax(0,1fr)] gap-x-4 gap-y-0.5 max-[40rem]:grid-cols-1",
    detailLabel: "text-sm text-muted-foreground",
    detailValue: "m-0 text-sm text-foreground [overflow-wrap:anywhere]",
    feedback: "m-0 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm",
    pagination: "flex w-full items-center justify-between gap-3"
  },
  variants: {
    error: {
      true: { feedback: "border-danger/30 bg-danger-subtle text-danger" },
      false: { feedback: "border-success/30 bg-success-subtle text-foreground" }
    }
  }
});

const css = partStyles();

type StatusTone = "accent" | "danger" | "neutral" | "success" | "warning";

/** Answers "is anything wrong, and what do I do" before any other content on the screen. */
export function StatusSummary({
  actions,
  badge,
  children,
  description,
  title,
  tone
}: Readonly<{
  actions?: ReactNode;
  badge: string;
  children?: ReactNode;
  description: ReactNode;
  title: string;
  tone: StatusTone;
}>) {
  return (
    <Panel>
      <div className={css.summary()}>
        <div className={css.summaryCopy()}>
          <Badge tone={tone} variant="status">
            {badge}
          </Badge>
          <h2 className={css.summaryTitle()}>{title}</h2>
          <p className={css.summaryDescription()}>{description}</p>
        </div>
        {actions ? <div className={css.summaryActions()}>{actions}</div> : null}
      </div>
      {children}
    </Panel>
  );
}

export function Facts({
  items
}: Readonly<{ items: readonly { readonly label: string; readonly value: ReactNode }[] }>) {
  return (
    <dl className={css.facts()}>
      {items.map((item) => (
        <div key={item.label}>
          <dt className={css.factLabel()}>{item.label}</dt>
          <dd className={css.factValue()}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Rows({ children }: Readonly<{ children: ReactNode }>) {
  return <ul className={css.rows()}>{children}</ul>;
}

export function Row({
  children,
  description,
  title
}: Readonly<{ children?: ReactNode; description?: ReactNode; title: ReactNode }>) {
  return (
    <li className={css.row()}>
      <div className={css.rowCopy()}>
        <strong className={css.rowTitle()}>{title}</strong>
        {description ? <span className={css.rowDescription()}>{description}</span> : null}
      </div>
      {children ? <div className={css.rowActions()}>{children}</div> : null}
    </li>
  );
}

interface Detail {
  readonly label: string;
  readonly mono?: boolean;
  readonly value: ReactNode;
}

export function Details({ items }: Readonly<{ items: readonly Detail[] }>) {
  return (
    <dl className={css.details()}>
      {items.map((item) => (
        <div className={css.detail()} key={item.label}>
          <dt className={css.detailLabel()}>{item.label}</dt>
          <dd className={css.detailValue({ className: item.mono ? "font-mono" : undefined })}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A list row that opens to its identifiers, so codes and IDs stay available without filling the list. */
export function RecordRow({
  actions,
  children,
  details
}: Readonly<{ actions?: ReactNode; children: ReactNode; details: readonly Detail[] }>) {
  return (
    <li>
      <CollapsibleRoot className={css.recordRoot()}>
        <div className={css.recordLine()}>
          <CollapsibleTrigger className={css.recordTrigger()}>
            {children}
            <CollapsibleIndicator />
          </CollapsibleTrigger>
          {actions ? <div className={css.recordActions()}>{actions}</div> : null}
        </div>
        <CollapsiblePanel>
          <CollapsibleContent className="border-t-0 bg-subtle px-5 py-4 max-[48rem]:px-4">
            <Details items={details} />
          </CollapsibleContent>
        </CollapsiblePanel>
      </CollapsibleRoot>
    </li>
  );
}

export function Disclosure({ children, title }: Readonly<{ children: ReactNode; title: string }>) {
  return (
    <CollapsibleRoot className="rounded-xl">
      <CollapsibleTrigger className="min-h-12 rounded-xl px-5 max-[48rem]:px-4">
        {title}
        <CollapsibleIndicator />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <CollapsibleContent className="grid gap-4 px-5 py-4 max-[48rem]:px-4">{children}</CollapsibleContent>
      </CollapsiblePanel>
    </CollapsibleRoot>
  );
}

export function ConsoleFeedback({
  action,
  children,
  error
}: Readonly<{ action?: ReactNode; children: ReactNode; error: boolean }>) {
  return (
    <div className={partStyles({ error }).feedback()} role={error ? "alert" : "status"}>
      <span>{children}</span>
      {action}
    </div>
  );
}

interface ListPaginationProps {
  readonly busy: boolean;
  readonly hasNext: boolean;
  readonly hasPrevious: boolean;
  readonly label: string;
  readonly onNext: () => void;
  readonly onPrevious: () => void;
  readonly page: number;
}

/** Panel footer for cursor lists. Returns undefined for a single page so the panel drops its footer. */
export function listPagination(props: ListPaginationProps): ReactNode {
  if (!props.hasNext && !props.hasPrevious) return undefined;
  return <ListPagination {...props} />;
}

function ListPagination({ busy, hasNext, hasPrevious, label, onNext, onPrevious, page }: ListPaginationProps) {
  const copy = useMessages().admin.common;
  return (
    <nav aria-label={label} className={css.pagination()}>
      <span aria-live="polite">{formatMessage(copy.page, { page })}</span>
      <span className="flex gap-2">
        <Button type="button" disabled={!hasPrevious || busy} onClick={onPrevious}>
          {copy.previous}
        </Button>
        <Button type="button" disabled={!hasNext || busy} onClick={onNext}>
          {busy ? copy.loading : copy.next}
        </Button>
      </span>
    </nav>
  );
}
