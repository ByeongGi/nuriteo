"use client";

import { ConsoleFeedback, RecordRow, Rows, listPagination } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useUpdateApprovalHistory } from "#src/app/(admin)/admin/system/updates/_hooks/use-update-readiness-console.ts";
import { updateValueLabel } from "#src/app/(admin)/admin/system/updates/_utils/update-copy.ts";
import type { AdminUpdateHistory } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

export function UpdateApprovalHistory({ history }: { readonly history: AdminUpdateHistory }) {
  const { loading, nextPage, page, pageError, pageIndex, pages, previousPage } = useUpdateApprovalHistory(history);

  return (
    <>
      {pageError ? <ConsoleFeedback error>{pageError}</ConsoleFeedback> : null}
      <Panel
        flush
        title="승인 기록"
        description="승인은 기록일 뿐이며, 업데이트가 실행됐다는 뜻은 아닙니다."
        footer={listPagination({
          busy: loading,
          hasNext: pageIndex < pages.length - 1 || page.nextCursor !== null,
          hasPrevious: pageIndex > 0,
          label: "업데이트 승인 이력 페이지 이동",
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {page.items.length === 0 ? (
          <EmptyState title="아직 승인한 업데이트가 없습니다">업데이트할 준비가 되면 현재 상태 탭에서 승인할 수 있습니다.</EmptyState>
        ) : (
          <Rows>
            {page.items.map((item) => (
              <RecordRow
                key={item.id}
                details={[
                  { label: "대상 릴리스", mono: true, value: item.targetRelease },
                  { label: "기록 번호", mono: true, value: item.id }
                ]}
              >
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="font-medium">{updateValueLabel(item.targetRelease)} 업데이트 승인</span>
                  <time className="text-muted-foreground" dateTime={item.occurredAt}>{formatDateTime(item.occurredAt)}</time>
                </span>
              </RecordRow>
            ))}
          </Rows>
        )}
      </Panel>
    </>
  );
}
