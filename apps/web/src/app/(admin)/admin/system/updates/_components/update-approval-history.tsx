"use client";

import {
  ConsoleFeedback,
  RecordRow,
  Rows,
  listPagination
} from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useUpdateApprovalHistory } from "#src/app/(admin)/admin/system/updates/_hooks/use-update-readiness-console.ts";
import { updateValueLabel } from "#src/app/(admin)/admin/system/updates/_utils/update-copy.ts";
import type { AdminUpdateHistory } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { formatMessage } from "#src/i18n/format.ts";

export function UpdateApprovalHistory({ history }: { readonly history: AdminUpdateHistory }) {
  const t = useMessages();
  const historyCopy = t.admin.updates.history;
  const { loading, nextPage, page, pageError, pageIndex, pages, previousPage } = useUpdateApprovalHistory(history);

  return (
    <>
      {pageError ? <ConsoleFeedback error>{pageError}</ConsoleFeedback> : null}
      <Panel
        flush
        title={historyCopy.title}
        description={historyCopy.description}
        footer={listPagination({
          busy: loading,
          hasNext: pageIndex < pages.length - 1 || page.nextCursor !== null,
          hasPrevious: pageIndex > 0,
          label: historyCopy.pages,
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {page.items.length === 0 ? (
          <EmptyState title={historyCopy.emptyTitle}>{historyCopy.emptyBody}</EmptyState>
        ) : (
          <Rows>
            {page.items.map((item) => (
              <RecordRow
                key={item.id}
                details={[
                  { label: historyCopy.targetRelease, mono: true, value: item.targetRelease },
                  { label: historyCopy.recordId, mono: true, value: item.id }
                ]}
              >
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="font-medium">
                    {formatMessage(historyCopy.approved, { target: updateValueLabel(item.targetRelease, t) })}
                  </span>
                  <time className="text-muted-foreground" dateTime={item.occurredAt}>
                    {formatDateTime(item.occurredAt, t)}
                  </time>
                </span>
              </RecordRow>
            ))}
          </Rows>
        )}
      </Panel>
    </>
  );
}
