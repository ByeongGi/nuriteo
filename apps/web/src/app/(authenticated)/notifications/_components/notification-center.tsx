"use client";

import type { NotificationInbox, NotificationInboxItem } from "@nuriteo/api-client";
import Link from "next/link";
import { tv } from "tailwind-variants";

import { useNotificationCenter } from "@/app/(authenticated)/notifications/_hooks/use-notification-center.ts";
import { notificationCopy } from "@/app/(authenticated)/notifications/_utils/notification-copy.ts";
import { SystemStateFeedback } from "@/app/_components/system-state-message.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useLocale, useMessages } from "@/i18n/i18n-provider.tsx";
import type { Locale } from "@/i18n/locale.ts";
import { dateFormatFor } from "@/lib/relative-time.ts";
import { TabsIndicator, TabsList, TabsPanel, TabsRoot, TabsTab } from "@/components/ui/tabs.tsx";

const notificationCenterStyles = tv({
  slots: {
    toolbar:
      "grid items-center gap-3 border-b border-border px-5 py-4 md:grid-cols-[minmax(14rem,1fr)_auto] max-[48rem]:px-4",
    list: "m-0 grid list-none divide-y divide-border p-0",
    item: "flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-3 px-5 py-4 max-[48rem]:px-4",
    copy: "grid min-w-0 flex-1 basis-72 gap-1",
    heading: "flex min-w-0 flex-wrap items-center gap-2",
    title: "m-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]",
    summary: "m-0 text-sm leading-relaxed text-muted-foreground",
    meta: "m-0 text-xs text-subtle-foreground",
    actions: "flex flex-wrap gap-2"
  },
  variants: {
    unread: { true: { title: "font-semibold", item: "bg-selected/50" }, false: {} }
  },
  defaultVariants: { unread: false }
});

export interface NotificationCenterProps {
  readonly initialActive: NotificationInbox;
  readonly initialArchived: NotificationInbox;
}

type NotificationCenterState = ReturnType<typeof useNotificationCenter>;

export function NotificationCenter({ initialActive, initialArchived }: NotificationCenterProps) {
  const m = useMessages().accountPages.notifications;
  const center = useNotificationCenter(initialActive, initialArchived);
  const { active, archived, feedback, selectView, view } = center;
  const neverNotified = active.items.length === 0 && archived.items.length === 0;

  return (
    <Page>
      <PageHeader
        title={m.title}
        description={active.unreadCount > 0 ? formatMessage(m.unreadCount, { count: active.unreadCount }) : undefined}
        actions={
          <Link className={buttonVariants({ className: "no-underline" })} href="/account/notifications">
            {m.emailSettings}
          </Link>
        }
      />
      <SystemStateFeedback feedback={feedback} />
      {neverNotified ? (
        <Panel flush>
          <EmptyState title={m.neverTitle}>{m.neverBody}</EmptyState>
        </Panel>
      ) : (
        <TabsRoot value={view} onValueChange={selectView}>
          <TabsList aria-label={m.listLabel}>
            <TabsTab value="active">{m.inbox}</TabsTab>
            <TabsTab value="archived">{m.archive}</TabsTab>
            <TabsIndicator />
          </TabsList>
          <TabsPanel value={view} aria-busy={center.isFiltering}>
            <Panel flush>
              <NotificationList center={center} />
            </Panel>
          </TabsPanel>
        </TabsRoot>
      )}
    </Page>
  );
}

function NotificationList({ center }: Readonly<{ center: NotificationCenterState }>) {
  const m = useMessages().accountPages.notifications;
  const styles = notificationCenterStyles();
  const {
    classification,
    clearFilters,
    collection,
    isPending,
    loadMore,
    query,
    setClassification,
    setQuery,
    showFilters,
    view,
    visibleItems
  } = center;
  const noResultHint = collection.nextCursor === null ? m.noMatchHint : m.notLoadedHint;
  const loadMoreLabel = isPending ? m.loadingMore : m.loadMore;

  if (collection.items.length === 0 && collection.nextCursor === null) {
    if (view === "archived") return <EmptyState title={m.archivedEmptyTitle}>{m.archivedEmptyBody}</EmptyState>;
    return <EmptyState title={m.inboxEmptyTitle}>{m.inboxEmptyBody}</EmptyState>;
  }

  return (
    <>
      {showFilters ? (
        <div className={styles.toolbar()} role="group" aria-label={m.findLabel}>
          <SearchField
            label={m.searchLabel}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder={m.searchPlaceholder}
          />
          <SegmentedControl
            aria-label={m.classificationLabel}
            value={classification}
            onValueChange={setClassification}
            options={[
              { value: "all", label: m.all },
              { value: "critical_security", label: m.classifications.critical_security },
              { value: "account_access", label: m.classifications.account_access },
              { value: "collaboration", label: m.classifications.collaboration },
              { value: "operations", label: m.classifications.operations }
            ]}
          />
        </div>
      ) : null}
      {visibleItems.length === 0 ? (
        <EmptyState title={m.noMatchTitle} action={<Button onClick={clearFilters}>{m.clearFilters}</Button>}>
          {noResultHint}
        </EmptyState>
      ) : (
        <ol className={styles.list()} aria-live="polite">
          {visibleItems.map((item) => (
            <NotificationItem center={center} item={item} key={item.id} />
          ))}
        </ol>
      )}
      {collection.nextCursor === null ? null : (
        <div className="border-t border-border px-5 py-4 text-center max-[48rem]:px-4">
          <Button disabled={isPending} onClick={loadMore}>
            {loadMoreLabel}
          </Button>
        </div>
      )}
    </>
  );
}

function NotificationItem({
  center,
  item
}: Readonly<{ center: NotificationCenterState; item: NotificationInboxItem }>) {
  const t = useMessages();
  const m = t.accountPages.notifications;
  const locale = useLocale();
  const styles = notificationCenterStyles({ unread: item.status === "unread" });
  const actionTone = ACTION_STATE_TONES[item.actionState];
  const { action, summary, title } = notificationCopy(item, t);
  return (
    <li className={styles.item()}>
      <div className={styles.copy()}>
        <div className={styles.heading()}>
          <h2 className={styles.title()}>{title}</h2>
          {item.status === "unread" ? (
            <Badge size="sm" tone="accent" variant="status">
              {m.newBadge}
            </Badge>
          ) : null}
          {item.actionState === "none" || actionTone === undefined ? null : (
            <Badge size="sm" tone={actionTone} variant="status">
              {m.actionStates[item.actionState]}
            </Badge>
          )}
        </div>
        <p className={styles.summary()}>{summary}</p>
        <p className={styles.meta()}>
          {m.classifications[item.classification]} ·{" "}
          <time dateTime={item.occurredAt}>{formatDate(item.occurredAt, locale)}</time>
          {item.occurrenceCount > 1 ? ` · ${formatMessage(m.occurrences, { count: item.occurrenceCount })}` : null}
        </p>
      </div>
      <div className={styles.actions()}>
        {action !== undefined && item.actionState === "pending" ? (
          <Link className={buttonVariants({ className: "no-underline" })} href={action.href}>
            {action.label}
          </Link>
        ) : null}
        <NotificationActions center={center} item={item} />
      </div>
    </li>
  );
}

function NotificationActions({
  center,
  item
}: Readonly<{ center: NotificationCenterState; item: NotificationInboxItem }>) {
  const m = useMessages().accountPages.notifications;
  const { changeStatus, isPending } = center;
  if (item.status === "archived") {
    return (
      <Button disabled={isPending} onClick={() => changeStatus(item, "read")}>
        {m.restore}
      </Button>
    );
  }
  return (
    <>
      {item.status === "unread" ? (
        <Button disabled={isPending} onClick={() => changeStatus(item, "read")}>
          {m.markRead}
        </Button>
      ) : (
        <Button
          className="max-[48rem]:-ml-4"
          variant="ghost"
          disabled={isPending}
          onClick={() => changeStatus(item, "unread")}
        >
          {m.markUnread}
        </Button>
      )}
      <Button
        aria-label={m.archiveAria}
        variant="ghost"
        disabled={isPending}
        onClick={() => changeStatus(item, "archived")}
      >
        {m.archiveButton}
      </Button>
    </>
  );
}

const ACTION_STATE_TONES: Readonly<Record<NotificationInboxItem["actionState"], "neutral" | "warning" | undefined>> = {
  canceled: "neutral",
  none: undefined,
  pending: "warning",
  resolved: "neutral"
};

function formatDate(value: string, locale: Locale) {
  return dateFormatFor(locale, { dateStyle: "long", timeStyle: "short" }).format(new Date(value));
}
