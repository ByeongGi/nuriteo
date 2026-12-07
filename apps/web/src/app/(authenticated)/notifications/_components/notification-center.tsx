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
import { TabsIndicator, TabsList, TabsPanel, TabsRoot, TabsTab } from "@/components/ui/tabs.tsx";

const notificationCenterStyles = tv({
  slots: {
    toolbar: "grid items-center gap-3 border-b border-border px-5 py-4 md:grid-cols-[minmax(14rem,1fr)_auto] max-[48rem]:px-4",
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
  const center = useNotificationCenter(initialActive, initialArchived);
  const { active, archived, feedback, selectView, view } = center;
  const neverNotified = active.items.length === 0 && archived.items.length === 0;

  return (
    <Page>
      <PageHeader
        title="알림"
        description={active.unreadCount > 0 ? `읽지 않은 알림이 ${active.unreadCount}개 있습니다.` : undefined}
        actions={<Link className={buttonVariants({ className: "no-underline" })} href="/account/notifications">이메일 알림 설정</Link>}
      />
      <SystemStateFeedback feedback={feedback} />
      {neverNotified ? (
        <Panel flush>
          <EmptyState title="아직 받은 알림이 없습니다">초대를 받거나 계정 보안에 변화가 생기면 여기에 알려 드립니다.</EmptyState>
        </Panel>
      ) : (
        <TabsRoot value={view} onValueChange={selectView}>
          <TabsList aria-label="알림 목록">
            <TabsTab value="active">받은 알림</TabsTab>
            <TabsTab value="archived">보관함</TabsTab>
            <TabsIndicator />
          </TabsList>
          <TabsPanel value={view} aria-busy={center.isFiltering}>
            <Panel flush><NotificationList center={center} /></Panel>
          </TabsPanel>
        </TabsRoot>
      )}
    </Page>
  );
}

function NotificationList({ center }: Readonly<{ center: NotificationCenterState }>) {
  const styles = notificationCenterStyles();
  const { classification, clearFilters, collection, isPending, loadMore, query, setClassification, setQuery, showFilters, view, visibleItems } = center;
  const noResultHint = collection.nextCursor === null ? "다른 검색어나 분류로 찾아보세요." : "아직 불러오지 않은 알림에 있을 수 있습니다. 아래에서 더 불러오세요.";
  const loadMoreLabel = isPending ? "불러오는 중…" : "알림 더 보기";

  if (collection.items.length === 0 && collection.nextCursor === null) {
    if (view === "archived") return <EmptyState title="보관한 알림이 없습니다">받은 알림에서 ‘보관’을 누르면 여기로 옮겨집니다.</EmptyState>;
    return <EmptyState title="새 알림이 없습니다">모두 정리했습니다. 이전 알림은 보관함에 있습니다.</EmptyState>;
  }

  return (
    <>
      {showFilters ? (
        <div className={styles.toolbar()} role="group" aria-label="알림 찾기">
          <SearchField label="알림 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="제목이나 내용 검색" />
          <SegmentedControl
            aria-label="알림 분류"
            value={classification}
            onValueChange={setClassification}
            options={[
              { value: "all", label: "전체" },
              { value: "critical_security", label: classificationLabels.critical_security },
              { value: "account_access", label: classificationLabels.account_access },
              { value: "collaboration", label: classificationLabels.collaboration },
              { value: "operations", label: classificationLabels.operations }
            ]}
          />
        </div>
      ) : null}
      {visibleItems.length === 0 ? (
        <EmptyState title="조건에 맞는 알림이 없습니다" action={<Button onClick={clearFilters}>검색 조건 지우기</Button>}>
          {noResultHint}
        </EmptyState>
      ) : (
        <ol className={styles.list()} aria-live="polite">
          {visibleItems.map((item) => <NotificationItem center={center} item={item} key={item.id} />)}
        </ol>
      )}
      {collection.nextCursor === null ? null : (
        <div className="border-t border-border px-5 py-4 text-center max-[48rem]:px-4">
          <Button disabled={isPending} onClick={loadMore}>{loadMoreLabel}</Button>
        </div>
      )}
    </>
  );
}

function NotificationItem({ center, item }: Readonly<{ center: NotificationCenterState; item: NotificationInboxItem }>) {
  const styles = notificationCenterStyles({ unread: item.status === "unread" });
  const actionState = actionStateBadges[item.actionState];
  const { action, summary, title } = notificationCopy(item);
  return (
    <li className={styles.item()}>
      <div className={styles.copy()}>
        <div className={styles.heading()}>
          <h2 className={styles.title()}>{title}</h2>
          {item.status === "unread" ? <Badge size="sm" tone="accent" variant="status">새 알림</Badge> : null}
          {actionState === undefined ? null : <Badge size="sm" tone={actionState.tone} variant="status">{actionState.label}</Badge>}
        </div>
        <p className={styles.summary()}>{summary}</p>
        <p className={styles.meta()}>
          {classificationLabels[item.classification]} · <time dateTime={item.occurredAt}>{formatDate(item.occurredAt)}</time>
          {item.occurrenceCount > 1 ? ` · ${item.occurrenceCount}번 발생` : null}
        </p>
      </div>
      <div className={styles.actions()}>
        {action !== undefined && item.actionState === "pending" ? <Link className={buttonVariants({ className: "no-underline" })} href={action.href}>{action.label}</Link> : null}
        <NotificationActions center={center} item={item} />
      </div>
    </li>
  );
}

function NotificationActions({ center, item }: Readonly<{ center: NotificationCenterState; item: NotificationInboxItem }>) {
  const { changeStatus, isPending } = center;
  if (item.status === "archived") {
    return <Button disabled={isPending} onClick={() => changeStatus(item, "read")}>알림 복원</Button>;
  }
  return (
    <>
      {item.status === "unread"
        ? <Button disabled={isPending} onClick={() => changeStatus(item, "read")}>읽음으로 표시</Button>
        : <Button className="max-[48rem]:-ml-4" variant="ghost" disabled={isPending} onClick={() => changeStatus(item, "unread")}>읽지 않음으로 표시</Button>}
      <Button aria-label="알림 보관" variant="ghost" disabled={isPending} onClick={() => changeStatus(item, "archived")}>보관</Button>
    </>
  );
}

const classificationLabels = {
  account_access: "계정",
  collaboration: "협업",
  critical_security: "보안",
  operations: "서버 운영"
} satisfies Record<NotificationInboxItem["classification"], string>;

const actionStateBadges: Readonly<Record<NotificationInboxItem["actionState"], { readonly label: string; readonly tone: "neutral" | "warning" } | undefined>> = {
  canceled: { label: "취소됨", tone: "neutral" },
  none: undefined,
  pending: { label: "할 일", tone: "warning" },
  resolved: { label: "처리됨", tone: "neutral" }
};

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "long", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(value));
}
