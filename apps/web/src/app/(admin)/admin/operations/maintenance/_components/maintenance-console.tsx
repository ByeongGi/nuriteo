"use client";

import { ConsoleFeedback, Facts, Row, Rows, StatusSummary } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { useMaintenanceConsole } from "#src/app/(admin)/admin/operations/maintenance/_hooks/use-maintenance-console.ts";
import type { AdminMaintenanceStatus } from "#src/app/(admin)/admin/operations/maintenance/_utils/maintenance-model.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

const PHASES = {
  active: {
    badge: "정상 운영",
    description: "모든 사용자가 프로젝트를 보고 저장할 수 있습니다.",
    title: "점검 모드가 꺼져 있습니다",
    tone: "success"
  },
  draining: {
    badge: "전환 중",
    description: "새 저장은 이미 막았고, 먼저 시작된 저장이 끝나기를 기다립니다. 이 화면을 닫아도 계속 진행됩니다.",
    title: "점검 모드로 바꾸고 있습니다",
    tone: "warning"
  },
  maintenance: {
    badge: "점검 중",
    description: "사용자는 프로젝트를 볼 수 있지만 저장하거나 수정할 수 없습니다. 작업이 끝나면 점검 모드를 끄세요.",
    title: "점검 모드가 켜져 있습니다",
    tone: "warning"
  }
} as const;

export function MaintenanceConsole({ initial }: { readonly initial: AdminMaintenanceStatus }) {
  const { closeConfirmation, confirming, feedback, mutation, openConfirmation, reload, status, update } = useMaintenanceConsole(initial);
  const phase = PHASES[status.phase];
  const enabled = status.phase === "maintenance";

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader title="점검 모드" description="업데이트나 복구를 하는 동안 저장과 수정을 잠시 막습니다. 보기는 계속할 수 있습니다." />
      <StatusSummary
        actions={<PhaseAction phase={status.phase} pending={mutation.isPending} onOpen={openConfirmation} onReload={reload} />}
        badge={phase.badge}
        description={phase.description}
        title={phase.title}
        tone={phase.tone}
      >
        <Facts items={[
          { label: "새 저장과 수정", value: status.writeAdmissionOpen ? "가능" : "차단됨" },
          { label: "처리 중인 저장", value: `${status.activeWrites}개` }
        ]} />
        {feedback ? <ConsoleFeedback error={feedback.error} action={feedback.error && <Button type="button" onClick={reload}>현재 상태 확인</Button>}>{feedback.text}</ConsoleFeedback> : null}
      </StatusSummary>
      <Panel
        flush
        title={status.phase === "active" ? "점검 모드를 켜면" : "점검 중에는"}
        footer="최근 관리자 재인증이 필요합니다. 종료 제한 시간을 넘기면 안전을 위해 차단 상태를 유지합니다. 이때는 현재 상태를 확인한 뒤 다시 시도하세요."
      >
        <Rows>
          <Row title="프로젝트 보기" description="평소처럼 열어 볼 수 있습니다."><Badge size="sm" tone="success" variant="status">가능</Badge></Row>
          <Row title="저장과 수정" description="새 저장과 변경 요청은 거부되고, 사용자 화면에 점검 중이라는 안내가 나타납니다."><Badge size="sm" tone="warning" variant="status">차단</Badge></Row>
          <Row title="이미 시작된 저장" description="중간에 끊지 않고 끝날 때까지 기다린 뒤 점검 모드로 바뀝니다."><Badge size="sm" tone="neutral" variant="status">완료 후 전환</Badge></Row>
        </Rows>
      </Panel>
      <ConfirmationDialog
        open={confirming}
        busy={mutation.isPending}
        title={enabled ? "점검 모드를 끌까요?" : "점검 모드를 켤까요?"}
        description={enabled
          ? "모든 사용자가 바로 다시 저장할 수 있습니다. 업데이트나 복구 작업이 끝났는지 먼저 확인하세요."
          : "지금부터 모든 사용자의 새 저장과 수정이 거부됩니다. 이미 시작된 저장이 끝난 뒤 전환되며, 점검 모드는 언제든 끌 수 있습니다."}
        confirmLabel={confirmLabel(enabled, mutation.isPending)}
        tone={enabled ? "primary" : "danger"}
        onCancel={closeConfirmation}
        onConfirm={() => void update(!enabled)}
      />
    </Page>
  );
}

function PhaseAction({ onOpen, onReload, pending, phase }: {
  readonly onOpen: () => void;
  readonly onReload: () => void;
  readonly pending: boolean;
  readonly phase: AdminMaintenanceStatus["phase"];
}) {
  if (phase === "draining") return <Button type="button" onClick={onReload}>현재 상태 확인</Button>;
  if (phase === "maintenance") return <Button type="button" variant="primary" disabled={pending} onClick={onOpen}>점검 모드 끄기</Button>;
  return <Button type="button" disabled={pending} onClick={onOpen}>점검 모드 켜기</Button>;
}

function confirmLabel(enabled: boolean, pending: boolean): string {
  if (pending) return enabled ? "끄는 중…" : "진행 중인 저장을 기다리는 중…";
  return enabled ? "점검 모드 끄기" : "점검 모드 켜기";
}
