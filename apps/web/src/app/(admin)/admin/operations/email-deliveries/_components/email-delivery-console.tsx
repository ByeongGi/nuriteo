"use client";

import type { EmailDelivery, EmailDeliveryCollection, EmailDeliveryState } from "@nuriteo/api-client";
import Link from "next/link";

import { ConsoleFeedback, RecordRow, Rows, StatusSummary, listPagination } from "#src/app/(admin)/admin/operations/_components/console-parts.tsx";
import { formatDateTime } from "#src/app/(admin)/admin/operations/_utils/format.ts";
import { useEmailDeliveryConsole } from "#src/app/(admin)/admin/operations/email-deliveries/_hooks/use-email-delivery-console.ts";
import type { EmailDeliveryAction } from "#src/app/(admin)/admin/operations/email-deliveries/_hooks/use-email-delivery-console.ts";
import { Badge } from "#src/components/ui/badge.tsx";
import { Button } from "#src/components/ui/button.tsx";
import { ConfirmationDialog } from "#src/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { SelectField } from "#src/components/ui/field.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

const STATES: Readonly<Record<EmailDeliveryState, { readonly empty: string; readonly label: string; readonly tone: Tone }>> = {
  dead_letter: { label: "보내지 못함", tone: "danger", empty: "모두 보냈거나 보내는 중입니다. 보내지 못한 이메일이 생기면 여기에서 다시 보낼 수 있습니다." },
  retry_wait: { label: "다시 시도 예정", tone: "warning", empty: "일시적인 오류로 다시 시도할 이메일이 여기에 나타납니다." },
  pending: { label: "보낼 예정", tone: "neutral", empty: "차례를 기다리는 이메일이 여기에 나타납니다." },
  sending: { label: "보내는 중", tone: "accent", empty: "지금 메일 서버로 보내고 있는 이메일이 여기에 나타납니다." },
  sent: { label: "보냄", tone: "success", empty: "초대나 보안 알림을 이메일로 보내면 여기에 나타납니다." },
  canceled: { label: "전송 취소", tone: "neutral", empty: "관리자가 전송을 취소한 이메일이 여기에 나타납니다." }
};

const STATE_OPTIONS = (Object.keys(STATES) as EmailDeliveryState[]).map((value) => ({ value, label: STATES[value].label }));

const TEMPLATES: Readonly<Record<string, string>> = {
  "access-token-lifecycle-v1": "액세스 토큰 알림",
  "activation.invited": "계정 초대",
  "identity.access.changed": "접근 권한 변경 알림",
  "identity.access_changed": "접근 권한 변경 알림",
  "identity.changed": "계정 변경 알림",
  "identity.password.changed": "비밀번호 변경 알림",
  "identity.password_changed": "비밀번호 변경 알림",
  "mfa.enrollment_required": "2단계 인증 등록 요청",
  "organization.invited": "조직 초대"
};

const FAILURES: Readonly<Record<string, string>> = {
  ambiguous: "메일 서버가 받았는지 확인하지 못했습니다",
  permanent: "메일 서버가 거부했습니다. 받는 주소를 확인하세요",
  transient: "메일 서버가 일시적으로 응답하지 않았습니다"
};

export function EmailDeliveryConsole({ initial }: { readonly initial: EmailDeliveryCollection }) {
  const {
    cancelConfirmation,
    collection,
    confirm,
    confirmation,
    feedback,
    mutation,
    nextPage,
    pageIndex,
    pages,
    previousPage,
    requestConfirmation,
    selectState,
    state
  } = useEmailDeliveryConsole(initial);

  return (
    <Page aria-busy={mutation.isPending}>
      <PageHeader title="이메일 전송" description="초대와 보안 알림이 잘 전달됐는지 확인하고, 보내지 못한 이메일을 다시 보냅니다. 이메일 본문은 표시하지 않습니다." />
      {collection.smtpConfigured ? null : (
        <StatusSummary
          actions={<Button render={<Link href="/admin/system/settings?category=smtp" />}>SMTP 설정 보기</Button>}
          badge="이메일 꺼짐"
          tone="warning"
          title="지금은 이메일을 보낼 수 없습니다"
          description="메일 서버(SMTP)가 연결되어 있지 않습니다. 앱 안의 알림은 계속 전달되며, 초대는 링크를 직접 전달해야 합니다."
        />
      )}
      {feedback ? <ConsoleFeedback error={feedback.error}>{feedback.text}</ConsoleFeedback> : null}
      <Panel
        flush
        title="전송 내역"
        actions={<SelectField className="w-44" label="전송 상태" labelHidden options={STATE_OPTIONS} value={state} disabled={mutation.isPending} onValueChange={(next) => void selectState(next as EmailDeliveryState)} />}
        footer={listPagination({
          busy: mutation.isPending,
          hasNext: pageIndex < pages.length - 1 || collection.nextCursor !== null,
          hasPrevious: pageIndex > 0,
          label: "이메일 전송 내역 페이지 이동",
          onNext: () => void nextPage(),
          onPrevious: previousPage,
          page: pageIndex + 1
        })}
      >
        {collection.items.length === 0
          ? <EmptyState title={`'${STATES[state].label}' 상태인 이메일이 없습니다`}>{STATES[state].empty}</EmptyState>
          : <Rows>{collection.items.map((delivery) => <DeliveryRow delivery={delivery} disabled={mutation.isPending} key={delivery.id} onAction={requestConfirmation} />)}</Rows>}
      </Panel>
      <DeliveryConfirmation busy={mutation.isPending} confirmation={confirmation} onCancel={cancelConfirmation} onConfirm={() => void confirm()} />
    </Page>
  );
}

function DeliveryRow({ delivery, disabled, onAction }: {
  readonly delivery: EmailDelivery;
  readonly disabled: boolean;
  readonly onAction: (action: EmailDeliveryAction) => void;
}) {
  const failure = delivery.errorClass === null ? undefined : FAILURES[delivery.errorClass] ?? "원인을 확인하지 못했습니다";
  const cancelable = delivery.state === "pending" || delivery.state === "retry_wait";
  let action;
  if (delivery.state === "dead_letter") action = <Button type="button" aria-label={`${delivery.recipientEmail} 다시 보내기`} disabled={disabled} onClick={() => onAction({ delivery, operation: "retry" })}>다시 보내기</Button>;
  if (cancelable) action = <Button type="button" aria-label={`${delivery.recipientEmail} 전송 취소`} disabled={disabled} onClick={() => onAction({ delivery, operation: "cancel" })}>전송 취소</Button>;
  return (
    <RecordRow
      actions={action}
      details={[
        { label: "시도 횟수", value: `${delivery.attemptCount}회` },
        { label: "메일 서버 응답 코드", value: delivery.smtpCode ?? "없음" },
        { label: "이메일 종류 코드", mono: true, value: delivery.templateId },
        { label: "연결된 항목", mono: true, value: `${delivery.resourceType} ${delivery.resourceId}` },
        { label: "전송 번호", mono: true, value: delivery.id }
      ]}
    >
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="flex flex-wrap items-center gap-2 font-medium text-foreground [overflow-wrap:anywhere]">{delivery.recipientEmail}<Badge size="sm" tone={STATES[delivery.state].tone} variant="status">{STATES[delivery.state].label}</Badge></span>
        <span className="text-muted-foreground">{TEMPLATES[delivery.templateId] ?? "알림"} · <time dateTime={delivery.updatedAt}>{formatDateTime(delivery.updatedAt)}</time></span>
        {failure ? <span className="text-danger">{failure}.</span> : null}
      </span>
    </RecordRow>
  );
}

function DeliveryConfirmation({ busy, confirmation, onCancel, onConfirm }: {
  readonly busy: boolean;
  readonly confirmation: EmailDeliveryAction | undefined;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const recipient = confirmation?.delivery.recipientEmail ?? "";
  if (confirmation?.operation === "cancel") {
    return (
      <ConfirmationDialog
        open
        busy={busy}
        cancelLabel="돌아가기"
        confirmLabel={busy ? "취소하는 중…" : "전송 취소"}
        title="이 이메일을 보내지 않을까요?"
        description={`${recipient} 주소로 보낼 이메일을 취소합니다. 되돌릴 수 없습니다. 초대나 계정은 그대로 유지됩니다. 최근 관리자 재인증이 필요합니다.`}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    );
  }
  return (
    <ConfirmationDialog
      open={confirmation !== undefined}
      busy={busy}
      confirmLabel={busy ? "요청하는 중…" : "다시 보내기"}
      title="이메일을 다시 보낼까요?"
      description={`${recipient} 주소로 다시 보냅니다. 이미 받은 경우 같은 이메일이 한 번 더 도착할 수 있습니다. 최근 관리자 재인증이 필요합니다.`}
      tone="primary"
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
