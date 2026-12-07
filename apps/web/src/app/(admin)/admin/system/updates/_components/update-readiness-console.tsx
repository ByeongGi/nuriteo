"use client";

import { ConsoleFeedback, Details, Disclosure, Facts, Row, Rows, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useUpdateReadinessConsole } from "#src/app/(admin)/admin/system/updates/_hooks/use-update-readiness-console.ts";
import { blockerCopy, updateValueLabel } from "#src/app/(admin)/admin/system/updates/_utils/update-copy.ts";
import type { AdminUpdateReadiness } from "#src/app/(admin)/admin/system/updates/_utils/update-model.ts";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

const STATES = {
  blocked: {
    badge: "업데이트 불가",
    description: "아래 문제를 해결하기 전에는 업데이트를 승인할 수 없습니다. 현재 버전은 계속 사용할 수 있습니다.",
    title: "업데이트 전에 해결할 문제가 있습니다",
    tone: "warning"
  },
  current: {
    badge: "할 일 없음",
    description: "설치된 버전에 필요한 업데이트가 모두 적용되어 있습니다. 새 릴리스가 나왔는지는 이 화면에서 확인하지 않습니다.",
    title: "설치된 버전을 그대로 사용하면 됩니다",
    tone: "success"
  },
  ready: {
    badge: "승인 대기",
    description: "사전 점검을 통과했습니다. 승인을 기록한 뒤 서버에서 업데이트를 실행하세요. 실행하기 전에 백업을 만들어 두세요.",
    title: "업데이트할 준비가 되었습니다",
    tone: "accent"
  }
} as const;

export function UpdateReadinessConsole({ readiness }: { readonly readiness: AdminUpdateReadiness }) {
  const { approve, closeConfirmation, confirming, error, mutation, notice, openConfirmation } = useUpdateReadinessConsole(readiness);
  const { compatibility, preflight } = readiness;
  const target = updateValueLabel(readiness.targetRelease);

  return (
    <>
      <StatusSummary
        {...STATES[readiness.state]}
        actions={readiness.approvalAllowed ? <Button type="button" variant="primary" disabled={mutation.isPending} onClick={openConfirmation}>업데이트 승인</Button> : undefined}
      >
        <Facts items={[
          { label: "설치된 버전", value: readiness.currentRelease },
          ...(readiness.state === "current" ? [] : [{ label: "업데이트할 버전", value: target }]),
          { label: "확인한 시각 (한국 시간)", value: <time dateTime={readiness.generatedAt}>{formatDateTime(readiness.generatedAt)}</time> }
        ]} />
        {notice ? <ConsoleFeedback error={false}>{notice}</ConsoleFeedback> : null}
        {error ? <ConsoleFeedback error>{error}</ConsoleFeedback> : null}
      </StatusSummary>

      {readiness.blockers.length > 0 ? (
        <Panel flush title="먼저 해결할 문제" description="해결한 뒤 이 페이지를 새로 고치면 다시 점검합니다.">
          <Rows>
            {readiness.blockers.map((blocker) => {
              const copy = blockerCopy(blocker);
              return <Row key={blocker.code} title={copy.title} description={copy.action} />;
            })}
          </Rows>
        </Panel>
      ) : null}

      <Disclosure title="기술 정보">
        <Details items={[
          { label: "사전 점검", value: preflight.state === "passed" ? "통과" : "중단됨" },
          ...(preflight.blockerCode === null ? [] : [{ label: "중단 코드", mono: true, value: preflight.blockerCode }]),
          { label: "대상 릴리스", mono: true, value: readiness.targetRelease },
          { label: "데이터베이스 상태", value: preflight.schemaState === null ? "확인 불가" : updateValueLabel(preflight.schemaState) },
          { label: "데이터베이스 버전", value: `현재 ${preflight.currentMigration ?? "확인 불가"}, 필요 ${preflight.targetMigration ?? "확인 불가"}` },
          { label: "설정 형식 버전", value: compatibility.configurationRegistryVersion },
          { label: "데이터베이스 변경", value: updateValueLabel(compatibility.schemaPolicy) },
          { label: "저장된 파일", value: updateValueLabel(compatibility.objectPolicy) },
          { label: "서버 이미지", value: updateValueLabel(compatibility.imagePolicy) },
          { label: "실패했을 때", value: updateValueLabel(compatibility.failurePolicy) }
        ]} />
        <p className="m-0">배포 도구는 업데이트 직전에 서버 이미지와 오브젝트 스토리지를 다시 확인합니다.</p>
      </Disclosure>

      <ConfirmationDialog
        open={confirming}
        busy={mutation.isPending}
        title="이 업데이트를 승인할까요?"
        description={`${target} 업데이트를 승인했다는 기록을 남깁니다. 업데이트는 시작되지 않으며, 서버에서 직접 실행해야 합니다. 최근 관리자 재인증이 필요합니다.`}
        confirmLabel={mutation.isPending ? "기록하는 중…" : "승인 기록"}
        tone="primary"
        onCancel={closeConfirmation}
        onConfirm={() => void approve()}
      />
    </>
  );
}
