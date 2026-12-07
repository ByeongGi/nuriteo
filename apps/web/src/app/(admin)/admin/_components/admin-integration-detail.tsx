"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";

import { Badge } from "#src/components/ui/badge.tsx";
import { CollapsibleContent, CollapsibleIndicator, CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from "#src/components/ui/collapsible.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

const integrationStyles = tv({
  slots: {
    list: "m-0 list-none p-0",
    row: "border-t border-border first:border-t-0",
    link: "flex min-h-18 items-center justify-between gap-4 px-5 py-3.5 text-foreground no-underline transition-colors hover:bg-hover focus-visible:outline-offset-[-2px] max-[48rem]:px-4",
    copy: "grid min-w-0 gap-0.5",
    name: "text-sm font-semibold [overflow-wrap:anywhere]",
    meta: "text-sm text-muted-foreground [overflow-wrap:anywhere]",
    trailing: "flex shrink-0 items-center gap-3 text-muted-foreground",
    status: "grid justify-items-start gap-2",
    statusTitle: "m-0 text-base font-semibold text-foreground",
    statusDescription: "m-0 text-sm text-muted-foreground text-pretty",
    actions: "flex flex-wrap gap-2 max-[40rem]:grid",
    facts: "m-0 grid gap-x-8 gap-y-4 min-[40rem]:grid-cols-2",
    fact: "grid min-w-0 content-start gap-0.5",
    factLabel: "text-sm text-muted-foreground",
    factValue: "m-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]"
  }
});

export type IntegrationState = "active" | "disabled";

export interface IntegrationFact {
  readonly label: string;
  readonly value: ReactNode;
}

function IntegrationBadge({ state }: { readonly state: IntegrationState }) {
  if (state === "active") return <Badge size="sm" tone="success" variant="status">사용 중</Badge>;
  return <Badge size="sm" variant="status">비활성</Badge>;
}

export function IntegrationList({ children, label }: { readonly children: ReactNode; readonly label: string }) {
  return <ul aria-label={label} className={integrationStyles().list()}>{children}</ul>;
}

export function IntegrationListItem({ href, meta, name, state }: {
  readonly href: string;
  readonly meta: ReactNode;
  readonly name: string;
  readonly state: IntegrationState;
}) {
  const styles = integrationStyles();
  return (
    <li className={styles.row()}>
      <Link className={styles.link()} href={href}>
        <span className={styles.copy()}>
          <span className={styles.name()}>{name}</span>
          <span className={styles.meta()}>{meta}</span>
        </span>
        <span className={styles.trailing()}><IntegrationBadge state={state} /><span aria-hidden="true">›</span></span>
      </Link>
    </li>
  );
}

/** Opens a detail screen: what the state means, then the one action that moves it forward. */
export function IntegrationStatus({ actions, children, description, state, title }: {
  readonly actions: ReactNode;
  readonly children?: ReactNode;
  readonly description: ReactNode;
  readonly state: IntegrationState;
  readonly title: string;
}) {
  const styles = integrationStyles();
  return (
    <Panel>
      <div className={styles.status()}>
        <IntegrationBadge state={state} />
        <h2 className={styles.statusTitle()}>{title}</h2>
        <p className={styles.statusDescription()}>{description}</p>
      </div>
      {children}
      <div className={styles.actions()}>{actions}</div>
    </Panel>
  );
}

export function IntegrationFacts({ items }: { readonly items: readonly IntegrationFact[] }) {
  const styles = integrationStyles();
  return (
    <dl className={styles.facts()}>
      {items.map((item) => (
        <div className={styles.fact()} key={item.label}>
          <dt className={styles.factLabel()}>{item.label}</dt>
          <dd className={styles.factValue()}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function IntegrationTechnicalDetails({ items }: { readonly items: readonly IntegrationFact[] }) {
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger>기술 정보<CollapsibleIndicator /></CollapsibleTrigger>
      <CollapsiblePanel><CollapsibleContent><IntegrationFacts items={items} /></CollapsibleContent></CollapsiblePanel>
    </CollapsibleRoot>
  );
}

export function formatIntegrationDate(value: string | null): string {
  if (value === null) return "확인 기록 없음";
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(value));
}
