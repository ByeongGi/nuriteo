"use client";

import type { MfaStatus } from "@nuriteo/api-client";
import dynamic from "next/dynamic";
import Link from "next/link";
import type { ReactNode } from "react";

import { useMfaSecurity } from "@/app/(public)/mfa/_hooks/use-mfa-security.ts";
import { MfaCodeForm } from "@/app/(public)/mfa/_components/mfa-code-form.tsx";
import { MfaRecoveryCodes } from "@/app/(public)/mfa/_components/mfa-recovery-codes.tsx";
import { mfaSecurityStyles } from "@/app/(public)/mfa/_components/security.styles.ts";
import { ProductEntryShell } from "@/app/_components/product-entry-shell.tsx";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";

const MfaEnrollmentPanel = dynamic(
  () => import("@/app/(public)/mfa/_components/mfa-enrollment-panel.tsx").then((module) => module.MfaEnrollmentPanel),
  {
    loading: () => <p className={mfaSecurityStyles().text()} aria-busy="true">QR 코드를 준비하는 중입니다…</p>,
    ssr: false
  }
);

interface MfaViewProps {
  readonly status: MfaStatus;
}

/** The security tab of account settings. The layout owns the main landmark and the h1. */
export function AccountSecurity({ status }: MfaViewProps) {
  const security = useMfaSecurity();
  const progress = enrollmentProgress(security);

  return (
    <>
      <SectionHeader title="보안" description="비밀번호 외에 본인임을 확인하는 방법을 관리합니다." />
      <PageForm>
        {progress === undefined ? <AccountSecurityState security={security} status={status} /> : <Panel title={progress.title}>{progress.content}</Panel>}
      </PageForm>
    </>
  );
}

function AccountSecurityState({ security, status }: MfaViewProps & { readonly security: MfaSecurityState }) {
  const styles = mfaSecurityStyles();
  const feedback = <MfaFeedback message={security.message} />;

  if (!status.localAccount) {
    return (
      <Panel title="회사 계정으로 보호되고 있습니다">
        <p className={styles.text()}>2단계 인증은 회사 로그인 서비스에서 관리합니다. 바꾸려면 회사 계정 설정을 이용하세요.</p>
      </Panel>
    );
  }

  if (!status.enrolled) {
    return (
      <Panel title="2단계 인증이 꺼져 있습니다" actions={<Badge size="sm" tone="warning" variant="status">꺼짐</Badge>}>
        <p className={styles.text()}>휴대폰의 인증 앱을 연결하면 앱에 표시되는 6자리 코드로 본인임을 한 번 더 확인할 수 있습니다. 설정에는 2분 정도 걸립니다.</p>
        <MfaDeadline status={status} />
        {feedback}
        <div className={styles.actions()}><Button variant="primary" disabled={security.isPending} onClick={security.begin}>{security.isPending ? "준비 중…" : "2단계 인증 켜기"}</Button></div>
      </Panel>
    );
  }

  return (
    <>
      <Panel title="2단계 인증이 켜져 있습니다" actions={<Badge size="sm" tone="success" variant="status">켜짐</Badge>}>
        <p className={styles.text()}>{recoveryCodeSummary(status)}</p>
      </Panel>
      <Panel title="이 브라우저에서 본인 확인" description="중요한 작업에서 다시 인증하라는 안내를 받았을 때 사용하세요.">
        <MfaCodeForm feedback={feedback} onSubmit={security.submitCode} pending={security.isPending} recoveryCodesRemaining={status.recoveryCodesRemaining} />
      </Panel>
      {status.required ? (
        <Panel title="2단계 인증 끄기"><p className={styles.text()}>관리자가 2단계 인증을 필수로 정해 끌 수 없습니다.</p></Panel>
      ) : (
        <Panel title="2단계 인증 끄기" tone="danger">
          <p className={styles.text()}>연결된 인증 앱과 남은 복구 코드를 더 이상 쓸 수 없고, 다른 기기에서는 모두 로그아웃됩니다. 다시 켜려면 처음부터 설정해야 합니다.</p>
          <div className={styles.actions()}><Button disabled={security.isPending} onClick={() => security.setConfirmingDisable(true)}>2단계 인증 끄기</Button></div>
        </Panel>
      )}
      <ConfirmationDialog
        busy={security.isPending}
        confirmLabel={security.isPending ? "끄는 중…" : "2단계 인증 끄기"}
        description="연결된 인증 앱과 복구 코드를 더 이상 쓸 수 없고, 다른 기기에서는 모두 로그아웃됩니다."
        open={security.confirmingDisable}
        title="2단계 인증을 끌까요?"
        onCancel={() => security.setConfirmingDisable(false)}
        onConfirm={() => void security.disable()}
      />
    </>
  );
}

/** Standalone enrollment. A restricted person cannot reach any other screen until this is done. */
export function MfaSetup({ displayName, status }: MfaViewProps & { readonly displayName: string }) {
  const styles = mfaSecurityStyles();
  const security = useMfaSecurity({ finishedHref: "/workspaces" });
  const progress = enrollmentProgress(security);
  const footer = <MfaEntryFooter security={security} status={status} />;

  if (progress !== undefined) {
    return <ProductEntryShell footer={footer} title={progress.title} titleId="mfa-setup-title">{progress.content}</ProductEntryShell>;
  }
  if (!status.localAccount) return <CompanyManagedMfa footer={footer} />;
  return (
    <ProductEntryShell
      description={`${displayName}님의 계정에 휴대폰 인증 앱을 연결합니다. 앱에 표시되는 6자리 코드로 본인임을 확인하며, 설정에는 2분 정도 걸립니다.`}
      footer={footer}
      title="2단계 인증을 켜세요"
      titleId="mfa-setup-title"
    >
      <div className={styles.stack()}>
        <MfaDeadline status={status} />
        <MfaFeedback message={security.message} />
        <Button size="lg" variant="primary" disabled={security.isPending} onClick={security.begin}>{security.isPending ? "준비 중…" : "설정 시작"}</Button>
      </div>
    </ProductEntryShell>
  );
}

export function MfaChallenge({ status }: MfaViewProps) {
  const styles = mfaSecurityStyles();
  const security = useMfaSecurity();
  const footer = <MfaEntryFooter security={security} status={status} />;

  if (!status.localAccount) return <CompanyManagedMfa footer={footer} />;
  if (security.message?.tone === "success") {
    return (
      <ProductEntryShell title="확인했습니다" titleId="mfa-challenge-title">
        <div className={styles.stack()}>
          <MfaFeedback message={security.message} />
          <Link className={buttonVariants({ className: "no-underline", size: "lg", variant: "primary" })} href="/workspaces">워크스페이스로 가기</Link>
        </div>
      </ProductEntryShell>
    );
  }
  return (
    <ProductEntryShell footer={footer} title="인증 코드를 입력하세요" titleId="mfa-challenge-title">
      <MfaCodeForm feedback={<MfaFeedback message={security.message} />} onSubmit={security.submitCode} pending={security.isPending} recoveryCodesRemaining={status.recoveryCodesRemaining} />
    </ProductEntryShell>
  );
}

function CompanyManagedMfa({ footer }: Readonly<{ footer: ReactNode }>) {
  return (
    <ProductEntryShell
      description="2단계 인증은 회사 로그인 서비스에서 관리합니다. 여기에서 설정할 것은 없습니다."
      footer={footer}
      title="회사 계정으로 보호되고 있습니다"
      titleId="mfa-company-title"
    />
  );
}

function MfaEntryFooter({ security, status }: MfaViewProps & { readonly security: MfaSecurityState }) {
  return (
    <>
      {status.restricted ? null : <Link className={buttonVariants({ className: "no-underline", variant: "ghost" })} href="/workspaces">워크스페이스로 돌아가기</Link>}
      <Button variant="ghost" disabled={security.isPending} onClick={security.signOut}>로그아웃 또는 계정 전환</Button>
    </>
  );
}

function MfaDeadline({ status }: MfaViewProps) {
  if (!status.required || status.enrolled) return null;
  if (status.restricted) {
    return (
      <SystemStateMessage tone="danger">
        계속하려면 2단계 인증 설정이 필요합니다. 관리자가 정한 기한이 지나 다른 화면을 열 수 없습니다. 프로젝트와 파일은 그대로 있습니다.
      </SystemStateMessage>
    );
  }
  const deadline = status.deadlineAt === null ? "곧" : `${new Date(status.deadlineAt).toLocaleString("ko-KR", { dateStyle: "long", timeStyle: "short" })}까지`;
  return <SystemStateMessage tone="warning">관리자가 2단계 인증을 필수로 정했습니다. {deadline} 켜지 않으면 설정할 때까지 다른 화면을 열 수 없습니다.</SystemStateMessage>;
}

function MfaFeedback({ message }: Readonly<{ message: MfaSecurityState["message"] }>) {
  if (message === undefined) return null;
  return <SystemStateMessage tone={message.tone === "error" ? "danger" : "success"}>{message.text}</SystemStateMessage>;
}

type MfaSecurityState = ReturnType<typeof useMfaSecurity>;

function enrollmentProgress(security: MfaSecurityState): { readonly content: ReactNode; readonly title: string } | undefined {
  const feedback = <MfaFeedback message={security.message} />;
  if (security.recoveryCodes !== undefined) {
    return {
      content: <MfaRecoveryCodes codes={security.recoveryCodes} feedback={feedback} onCopy={security.copyRecoveryCodes} onFinish={security.finishRecoveryConfirmation} saved={security.copiedRecoveryCodes} setSaved={security.setCopiedRecoveryCodes} />,
      title: "복구 코드를 저장하세요"
    };
  }
  if (security.enrollment !== undefined) {
    return {
      content: <MfaEnrollmentPanel enrollment={security.enrollment} feedback={feedback} pending={security.isPending} onSubmit={security.confirm} />,
      title: "인증 앱을 연결하세요"
    };
  }
  return undefined;
}

function recoveryCodeSummary({ recoveryCodesRemaining, required }: MfaStatus): string {
  if (recoveryCodesRemaining > 0) return `인증 앱이 연결되어 있습니다. 휴대폰을 잃어버렸을 때 쓸 복구 코드는 ${recoveryCodesRemaining}개 남았습니다.`;
  if (required) return "인증 앱이 연결되어 있지만 남은 복구 코드가 없습니다. 휴대폰을 바꾸기 전에 관리자에게 초기화를 요청하세요.";
  return "인증 앱이 연결되어 있지만 남은 복구 코드가 없습니다. 2단계 인증을 껐다가 다시 켜면 새 코드를 받습니다.";
}
