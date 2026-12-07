"use client";

import { ConsoleFeedback, RecordRow, Rows, listPagination } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useAuditLogTable } from "#src/app/(admin)/admin/system/audit-log/_hooks/use-audit-log-table.ts";
import { auditActionLabel, auditResultLabel, auditTargetLabel, unnamedActorLabel } from "#src/app/(admin)/admin/system/audit-log/_utils/audit-log-copy.ts";
import type { AuditEvent, AuditEventPage } from "#src/app/(admin)/admin/system/audit-log/_utils/audit-log-model.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

export function AuditLogTable({ initialPage }: { readonly initialPage: AuditEventPage }) {
  const { hasNext, hasPrevious, nextPage, page, pageIndex, previousPage, query } = useAuditLogTable(initialPage);

  return (
    <Page>
      <PageHeader title="감사 로그" description="누가 언제 무엇을 바꿨는지 최근 순서로 보여 줍니다. 항목을 누르면 식별 정보를 볼 수 있습니다. 시각은 한국 시간입니다." />
      {query.isFetchNextPageError ? <ConsoleFeedback error>다음 페이지를 불러오지 못했습니다. 잠시 뒤 다시 시도하세요.</ConsoleFeedback> : null}
      <Panel
        flush
        footer={listPagination({
          busy: query.isFetchingNextPage,
          hasNext,
          hasPrevious,
          label: "감사 로그 페이지 이동",
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {page.items.length === 0
          ? <EmptyState title="아직 기록이 없습니다">로그인, 초대, 설정 변경 같은 활동이 생기면 자동으로 기록됩니다.</EmptyState>
          : <Rows>{page.items.map((event) => <AuditRow event={event} key={event.id} />)}</Rows>}
      </Panel>
    </Page>
  );
}

function AuditRow({ event }: { readonly event: AuditEvent }) {
  const succeeded = event.result === "succeeded";
  return (
    <RecordRow
      details={[
        { label: "대상", value: auditTargetLabel(event.targetType) },
        { label: "대상 ID", mono: true, value: event.targetId },
        { label: "실행한 사람 ID", mono: true, value: event.actorId },
        { label: "작업 코드", mono: true, value: event.actionCode },
        { label: "기록 번호", mono: true, value: event.id }
      ]}
    >
      <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_13rem_11rem_4rem] items-center gap-x-4 gap-y-0.5 max-[64rem]:grid-cols-[minmax(0,1fr)_auto]">
        <span className="font-medium">{auditActionLabel(event.actionCode)}</span>
        <span className="text-muted-foreground [overflow-wrap:anywhere] max-[64rem]:col-start-1">{event.actorDisplayName ?? unnamedActorLabel(event.actorId)}</span>
        <time className="text-muted-foreground max-[64rem]:col-start-1" dateTime={event.occurredAt}>{formatDateTime(event.occurredAt)}</time>
        <span className="max-[64rem]:col-start-2 max-[64rem]:row-start-1"><Badge size="sm" tone={succeeded ? "success" : "danger"} variant="status">{auditResultLabel(event.result)}</Badge></span>
      </span>
    </RecordRow>
  );
}
