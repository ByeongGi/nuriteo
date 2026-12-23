"use client";

import {
  ConsoleFeedback,
  RecordRow,
  Rows,
  listPagination
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useAuditLogTable } from "#src/app/(admin)/admin/system/audit-log/_hooks/use-audit-log-table.ts";
import {
  auditActionLabel,
  auditResultLabel,
  auditTargetLabel,
  unnamedActorLabel
} from "#src/app/(admin)/admin/system/audit-log/_utils/audit-log-copy.ts";
import type { AuditEvent, AuditEventPage } from "#src/app/(admin)/admin/system/audit-log/_utils/audit-log-model.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function AuditLogTable({ initialPage }: { readonly initialPage: AuditEventPage }) {
  const t = useMessages();
  const copy = t.admin.auditLog.table;
  const { hasNext, hasPrevious, nextPage, page, pageIndex, previousPage, query } = useAuditLogTable(initialPage);

  return (
    <Page>
      <PageHeader title={copy.title} description={copy.description} />
      {query.isFetchNextPageError ? <ConsoleFeedback error>{copy.nextPageFailed}</ConsoleFeedback> : null}
      <Panel
        flush
        footer={listPagination({
          busy: query.isFetchingNextPage,
          hasNext,
          hasPrevious,
          label: copy.pagination,
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {page.items.length === 0 ? (
          <EmptyState title={copy.emptyTitle}>{copy.emptyBody}</EmptyState>
        ) : (
          <Rows>
            {page.items.map((event) => (
              <AuditRow event={event} key={event.id} />
            ))}
          </Rows>
        )}
      </Panel>
    </Page>
  );
}

function AuditRow({ event }: { readonly event: AuditEvent }) {
  const t = useMessages();
  const copy = t.admin.auditLog.table;
  const succeeded = event.result === "succeeded";
  return (
    <RecordRow
      details={[
        { label: copy.target, value: auditTargetLabel(event.targetType, t) },
        { label: copy.targetId, mono: true, value: event.targetId },
        { label: copy.actorId, mono: true, value: event.actorId },
        { label: copy.actionCode, mono: true, value: event.actionCode },
        { label: copy.recordId, mono: true, value: event.id }
      ]}
    >
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_13rem_11rem_4rem] items-center gap-x-4 gap-y-0.5 max-[64rem]:grid-cols-[minmax(0,1fr)_auto]">
        <span className="font-medium">{auditActionLabel(event.actionCode, t)}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere] max-[64rem]:col-start-1">
          {event.actorDisplayName ?? unnamedActorLabel(event.actorId, t)}
        </span>
        <time className="text-muted-foreground max-[64rem]:col-start-1" dateTime={event.occurredAt}>
          {formatDateTime(event.occurredAt, t)}
        </time>
        <span className="max-[64rem]:col-start-2 max-[64rem]:row-start-1">
          <Badge size="sm" tone={succeeded ? "success" : "danger"} variant="status">
            {auditResultLabel(event.result, t)}
          </Badge>
        </span>
      </span>
    </RecordRow>
  );
}
