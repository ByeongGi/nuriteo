"use client";

import type { AdminPolicyCleanupPreview } from "@nuriteo/api-client";
import Link from "next/link";

import { ConsoleFeedback, Facts, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatBytes, formatCount, formatDuration } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useCleanupPreview } from "#src/app/(admin)/admin/operations/storage-cleanup/_hooks/use-cleanup-preview.ts";
import { Button } from "#src/components/ui/button.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";

export function StorageCleanupPreview({ initial }: { readonly initial: AdminPolicyCleanupPreview }) {
  const { failure, mutation, preview, refresh } = useCleanupPreview(initial);
  const candidates = preview.eligibleCandidates;
  const reachedLimit = candidates >= preview.batchLimit;
  const amount = `${formatCount(candidates)}개${reachedLimit ? " 이상" : ""}`;

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader
        back={{ href: "/admin/operations", label: "운영 현황" }}
        title="저장 공간 정리"
        description="더 이상 쓰지 않는 파일이 얼마나 쌓였는지 확인합니다. 이 화면에서는 아무것도 삭제하지 않습니다."
      />
      <StatusSummary
        actions={<>
          <Button type="button" onClick={refresh} disabled={mutation.isPending}>{mutation.isPending ? "확인하는 중…" : "다시 확인"}</Button>
          <Button render={<Link href="/admin/system/settings?category=object_storage" />}>정리 설정</Button>
        </>}
        badge={preview.gcEnabled ? "자동 정리 켜짐" : "자동 정리 꺼짐"}
        tone={preview.gcEnabled ? "success" : "warning"}
        title={candidates === 0 ? "정리할 파일이 없습니다" : `정리할 수 있는 파일이 ${amount} 있습니다`}
        description={cleanupNote(preview)}
      >
        <Facts items={[
          { label: "정리할 파일", value: amount },
          { label: "비울 수 있는 공간", value: `${formatBytes(preview.expectedReclaimBytes)}${reachedLimit ? " 이상" : ""}` },
          { label: "삭제 전 보관 기간", value: preview.gracePeriodSeconds === 0 ? "없음" : formatDuration(preview.gracePeriodSeconds) }
        ]} />
        {reachedLimit ? <p className="m-0 text-sm text-muted-foreground">한 번에 {formatCount(preview.batchLimit)}개까지만 확인하므로 실제로는 더 많을 수 있습니다.</p> : null}
        {failure ? <ConsoleFeedback error>다시 확인하지 못했습니다. 위 숫자는 이전에 확인한 결과입니다.</ConsoleFeedback> : null}
      </StatusSummary>
    </Page>
  );
}

function cleanupNote({ eligibleCandidates, gcEnabled }: AdminPolicyCleanupPreview): string {
  if (!gcEnabled) return "쓰지 않는 파일이 저절로 지워지지 않습니다. 공간을 비우려면 정리 설정에서 자동 정리를 켜세요.";
  if (eligibleCandidates === 0) return "쓰지 않는 파일은 보관 기간이 지나면 자동으로 지워집니다. 할 일이 없습니다.";
  return "다음 자동 정리 때 지워집니다. 따로 할 일이 없습니다.";
}
