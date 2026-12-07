"use client";

import type { AdminBackupConsole, AdminBackupOperationCollection } from "@nuriteo/api-client";

import { ConsoleFeedback, Facts, Row, Rows, StatusSummary, listPagination } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatBytes, formatCount, formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { backupActionLabel, useBackupConsole } from "#src/app/(admin)/admin/operations/backups/_hooks/use-backup-console.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

type Operation = AdminBackupOperationCollection["items"][number];

const ALERTS: Readonly<Record<string, readonly [title: string, description: string]>> = {
  automatic_backup_paused: ["자동 백업이 꺼져 있습니다", "자동 백업 설정에서 다시 켜거나, 필요할 때마다 직접 백업하세요."],
  consecutive_failures: ["백업이 연속으로 실패하고 있습니다", "작업 기록에서 실패한 백업을 확인하고 백업 저장소의 연결과 남은 공간을 점검하세요."],
  latest_backup_overdue: ["마지막 백업이 오래되었습니다", "지금 백업한 뒤 자동 백업이 제때 실행되는지 확인하세요."],
  no_restore_point: ["아직 복구할 수 있는 백업이 없습니다", "지금 문제가 생기면 데이터를 되돌릴 수 없습니다. 첫 백업을 만들어 두세요."]
};

const RETENTION: Readonly<Record<string, string>> = { daily: "일간", monthly: "월간", pinned: "고정", weekly: "주간" };

const OPERATION_STATES = {
  cancelled: { label: "취소됨", tone: "neutral" },
  failed: { label: "실패", tone: "danger" },
  queued: { label: "대기 중", tone: "neutral" },
  running: { label: "진행 중", tone: "accent" },
  succeeded: { label: "완료", tone: "success" }
} as const satisfies Record<Operation["state"], { label: string; tone: string }>;

export function BackupOverview({ initial, initialOperations }: {
  readonly initial: AdminBackupConsole;
  readonly initialOperations: AdminBackupOperationCollection;
}) {
  const {
    feedback,
    mutation,
    nextOperationPage,
    operationPage,
    operationPageIndex,
    operationPageLoading,
    operationPages,
    previousOperationPage,
    run,
    state
  } = useBackupConsole(initial, initialOperations);
  const latest = state.restorePoints[0];
  const { policy } = state;

  return (
    <>
      <StatusSummary
        {...backupHealth(state.alerts)}
        actions={<Button type="button" variant="primary" disabled={mutation.isPending} onClick={() => void run("create")}>{mutation.isPending ? "요청하는 중…" : "지금 백업"}</Button>}
      >
        <Facts items={[
          { label: "마지막 백업", value: latest === undefined ? "없음" : formatDateTime(latest.completedAt) },
          { label: "보관 중인 백업", value: `${formatCount(state.restorePoints.length)}개` },
          { label: "자동 백업", value: policy.enabled ? `${policy.intervalHours}시간마다` : "꺼짐" }
        ]} />
        {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      </StatusSummary>

      {state.alerts.length > 1 ? (
        <Panel flush title="확인이 필요한 항목">
          <Rows>
            {state.alerts.map((alert) => {
              const [title, description] = ALERTS[alert.code] ?? [alert.message, undefined];
              return <Row key={alert.code} title={<><AlertBadge level={alert.level} /><span>{title}</span></>} description={description} />;
            })}
          </Rows>
        </Panel>
      ) : null}

      {state.restorePoints.length > 0 ? (
        <Panel flush title="보관 중인 백업" description="검증하면 백업 파일이 손상되지 않았는지 확인합니다. 실제 복구는 서버에서 nuriteo-server backup restore 명령으로 실행합니다.">
          <Rows>
            {state.restorePoints.map((point) => (
              <Row
                key={point.id}
                title={<time dateTime={point.completedAt}>{formatDateTime(point.completedAt)}</time>}
                description={`${formatBytes(point.payloadBytes)} · 파일 ${formatCount(point.objectCount)}개 · ${retentionLabel(point.retainedAs)}`}
              >
                <Button type="button" aria-label={`${formatDateTime(point.completedAt)} 백업 검증`} disabled={mutation.isPending} onClick={() => void run("verify", point.id)}>검증</Button>
              </Row>
            ))}
          </Rows>
        </Panel>
      ) : null}

      <Panel
        flush
        title="작업 기록"
        footer={listPagination({
          busy: operationPageLoading,
          hasNext: operationPageIndex < operationPages.length - 1 || operationPage.nextCursor !== null,
          hasPrevious: operationPageIndex > 0,
          label: "백업 작업 기록 페이지 이동",
          onNext: () => void nextOperationPage(),
          onPrevious: previousOperationPage,
          page: operationPageIndex + 1
        })}
      >
        {operationPage.items.length === 0
          ? <EmptyState title="아직 실행한 작업이 없습니다">자동 백업이나 직접 실행한 작업이 여기에 기록됩니다.</EmptyState>
          : <Rows>{operationPage.items.map((operation) => <OperationRow key={operation.id} operation={operation} />)}</Rows>}
      </Panel>
    </>
  );
}

function OperationRow({ operation }: { readonly operation: Operation }) {
  const state = OPERATION_STATES[operation.state];
  return (
    <Row
      title={backupActionLabel(operation.kind)}
      description={<>
        <time dateTime={operation.requestedAt}>{formatDateTime(operation.requestedAt)}</time> · {operation.source === "manual" ? "관리자가 실행" : "자동 실행"}
        {operation.failureCode ? <> · 오류 코드 <code>{operation.failureCode}</code></> : null}
      </>}
    >
      <Badge size="sm" tone={state.tone} variant="status">{state.label}</Badge>
    </Row>
  );
}

function AlertBadge({ level }: { readonly level: AdminBackupConsole["alerts"][number]["level"] }) {
  return level === "critical"
    ? <Badge size="sm" tone="danger" variant="status">긴급</Badge>
    : <Badge size="sm" tone="warning" variant="status">주의</Badge>;
}

function backupHealth(alerts: AdminBackupConsole["alerts"]): { readonly badge: string; readonly description: string; readonly title: string; readonly tone: "danger" | "success" | "warning" } {
  const [first] = alerts;
  if (first === undefined) return { badge: "정상", tone: "success", title: "백업이 잘 보관되고 있습니다", description: "문제가 생기면 마지막 백업 시점으로 되돌릴 수 있습니다." };
  const critical = alerts.some((alert) => alert.level === "critical");
  const severity = { badge: critical ? "긴급" : "주의", tone: critical ? "danger" : "warning" } as const;
  if (alerts.length > 1) return { ...severity, title: `백업에 확인할 문제가 ${alerts.length}개 있습니다`, description: "아래 항목을 차례로 확인하세요." };
  const [title, description] = ALERTS[first.code] ?? [first.message, "작업 기록을 확인하세요."];
  return { ...severity, title, description };
}

function retentionLabel(retainedAs: readonly string[]): string {
  if (retainedAs.length === 0) return "보관 기간 지남";
  return `${retainedAs.map((value) => RETENTION[value] ?? value).join(", ")} 보관`;
}
