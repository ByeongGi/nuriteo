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
import { formatMessage } from "#src/i18n/format.ts";
import { useLocale, useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

const MfaEnrollmentPanel = dynamic(
  () => import("@/app/(public)/mfa/_components/mfa-enrollment-panel.tsx").then((module) => module.MfaEnrollmentPanel),
  {
    loading: () => <PreparingQr />,
    ssr: false
  }
);

type MfaMessages = Messages["publicPages"]["mfa"];

function PreparingQr() {
  const m = useMessages().publicPages.mfa;
  return (
    <p className={mfaSecurityStyles().text()} aria-busy="true">
      {m.preparingQr}
    </p>
  );
}

interface MfaViewProps {
  readonly status: MfaStatus;
}

/** The security tab of account settings. The layout owns the main landmark and the h1. */
export function AccountSecurity({ status }: MfaViewProps) {
  const m = useMessages().publicPages.mfa;
  const security = useMfaSecurity();
  const progress = enrollmentProgress(security, m);

  return (
    <>
      <SectionHeader title={m.sectionTitle} description={m.sectionDescription} />
      <PageForm>
        {progress === undefined ? (
          <AccountSecurityState security={security} status={status} />
        ) : (
          <Panel title={progress.title}>{progress.content}</Panel>
        )}
      </PageForm>
    </>
  );
}

function AccountSecurityState({ security, status }: MfaViewProps & { readonly security: MfaSecurityState }) {
  const m = useMessages().publicPages.mfa;
  const styles = mfaSecurityStyles();
  const feedback = <MfaFeedback message={security.message} />;

  if (!status.localAccount) {
    return (
      <Panel title={m.companyManagedTitle}>
        <p className={styles.text()}>{m.companyManagedSettings}</p>
      </Panel>
    );
  }

  if (!status.enrolled) {
    return (
      <Panel
        title={m.offTitle}
        actions={
          <Badge size="sm" tone="warning" variant="status">
            {m.offBadge}
          </Badge>
        }
      >
        <p className={styles.text()}>{m.offDescription}</p>
        <MfaDeadline status={status} />
        {feedback}
        <div className={styles.actions()}>
          <Button variant="primary" disabled={security.isPending} onClick={security.begin}>
            {security.isPending ? m.preparing : m.turnOn}
          </Button>
        </div>
      </Panel>
    );
  }

  return (
    <>
      <Panel
        title={m.onTitle}
        actions={
          <Badge size="sm" tone="success" variant="status">
            {m.onBadge}
          </Badge>
        }
      >
        <p className={styles.text()}>{recoveryCodeSummary(status, m)}</p>
      </Panel>
      <Panel title={m.verifyHereTitle} description={m.verifyHereDescription}>
        <MfaCodeForm
          feedback={feedback}
          onSubmit={security.submitCode}
          pending={security.isPending}
          recoveryCodesRemaining={status.recoveryCodesRemaining}
        />
      </Panel>
      {status.required ? (
        <Panel title={m.turnOff}>
          <p className={styles.text()}>{m.requiredCannotTurnOff}</p>
        </Panel>
      ) : (
        <Panel title={m.turnOff} tone="danger">
          <p className={styles.text()}>{m.turnOffWarning}</p>
          <div className={styles.actions()}>
            <Button disabled={security.isPending} onClick={() => security.setConfirmingDisable(true)}>
              {m.turnOff}
            </Button>
          </div>
        </Panel>
      )}
      <ConfirmationDialog
        busy={security.isPending}
        confirmLabel={security.isPending ? m.turningOff : m.turnOff}
        description={m.turnOffConfirmDescription}
        open={security.confirmingDisable}
        title={m.turnOffConfirmTitle}
        onCancel={() => security.setConfirmingDisable(false)}
        onConfirm={() => void security.disable()}
      />
    </>
  );
}

/** Standalone enrollment. A restricted person cannot reach any other screen until this is done. */
export function MfaSetup({ displayName, status }: MfaViewProps & { readonly displayName: string }) {
  const m = useMessages().publicPages.mfa;
  const styles = mfaSecurityStyles();
  const security = useMfaSecurity({ finishedHref: "/workspaces" });
  const progress = enrollmentProgress(security, m);
  const footer = <MfaEntryFooter security={security} status={status} />;

  if (progress !== undefined) {
    return (
      <ProductEntryShell footer={footer} title={progress.title} titleId="mfa-setup-title">
        {progress.content}
      </ProductEntryShell>
    );
  }
  if (!status.localAccount) return <CompanyManagedMfa footer={footer} />;
  return (
    <ProductEntryShell
      description={formatMessage(m.setupDescription, { name: displayName })}
      footer={footer}
      title={m.setupTitle}
      titleId="mfa-setup-title"
    >
      <div className={styles.stack()}>
        <MfaDeadline status={status} />
        <MfaFeedback message={security.message} />
        <Button size="lg" variant="primary" disabled={security.isPending} onClick={security.begin}>
          {security.isPending ? m.preparing : m.startSetup}
        </Button>
      </div>
    </ProductEntryShell>
  );
}

export function MfaChallenge({ status }: MfaViewProps) {
  const m = useMessages().publicPages.mfa;
  const styles = mfaSecurityStyles();
  const security = useMfaSecurity();
  const footer = <MfaEntryFooter security={security} status={status} />;

  if (!status.localAccount) return <CompanyManagedMfa footer={footer} />;
  if (security.message?.tone === "success") {
    return (
      <ProductEntryShell title={m.verifiedTitle} titleId="mfa-challenge-title">
        <div className={styles.stack()}>
          <MfaFeedback message={security.message} />
          <Link
            className={buttonVariants({ className: "no-underline", size: "lg", variant: "primary" })}
            href="/workspaces"
          >
            {m.goToWorkspaces}
          </Link>
        </div>
      </ProductEntryShell>
    );
  }
  return (
    <ProductEntryShell footer={footer} title={m.challengeTitle} titleId="mfa-challenge-title">
      <MfaCodeForm
        feedback={<MfaFeedback message={security.message} />}
        onSubmit={security.submitCode}
        pending={security.isPending}
        recoveryCodesRemaining={status.recoveryCodesRemaining}
      />
    </ProductEntryShell>
  );
}

function CompanyManagedMfa({ footer }: Readonly<{ footer: ReactNode }>) {
  const m = useMessages().publicPages.mfa;
  return (
    <ProductEntryShell
      description={m.companyManagedEntry}
      footer={footer}
      title={m.companyManagedTitle}
      titleId="mfa-company-title"
    />
  );
}

function MfaEntryFooter({ security, status }: MfaViewProps & { readonly security: MfaSecurityState }) {
  const m = useMessages().publicPages.mfa;
  return (
    <>
      {status.restricted ? null : (
        <Link className={buttonVariants({ className: "no-underline", variant: "ghost" })} href="/workspaces">
          {m.backToWorkspaces}
        </Link>
      )}
      <Button variant="ghost" disabled={security.isPending} onClick={security.signOut}>
        {m.signOutOrSwitch}
      </Button>
    </>
  );
}

function MfaDeadline({ status }: MfaViewProps) {
  const m = useMessages().publicPages.mfa;
  const locale = useLocale();
  if (!status.required || status.enrolled) return null;
  if (status.restricted) {
    return <SystemStateMessage tone="danger">{m.restricted}</SystemStateMessage>;
  }
  const deadline =
    status.deadlineAt === null
      ? m.deadlineSoon
      : formatMessage(m.deadlineAt, {
          date: new Date(status.deadlineAt).toLocaleString(locale, { dateStyle: "long", timeStyle: "short" })
        });
  return <SystemStateMessage tone="warning">{deadline}</SystemStateMessage>;
}

function MfaFeedback({ message }: Readonly<{ message: MfaSecurityState["message"] }>) {
  if (message === undefined) return null;
  return <SystemStateMessage tone={message.tone === "error" ? "danger" : "success"}>{message.text}</SystemStateMessage>;
}

type MfaSecurityState = ReturnType<typeof useMfaSecurity>;

function enrollmentProgress(
  security: MfaSecurityState,
  m: MfaMessages
): { readonly content: ReactNode; readonly title: string } | undefined {
  const feedback = <MfaFeedback message={security.message} />;
  if (security.recoveryCodes !== undefined) {
    return {
      content: (
        <MfaRecoveryCodes
          codes={security.recoveryCodes}
          feedback={feedback}
          onCopy={security.copyRecoveryCodes}
          onFinish={security.finishRecoveryConfirmation}
          saved={security.copiedRecoveryCodes}
          setSaved={security.setCopiedRecoveryCodes}
        />
      ),
      title: m.saveRecoveryCodesTitle
    };
  }
  if (security.enrollment !== undefined) {
    return {
      content: (
        <MfaEnrollmentPanel
          enrollment={security.enrollment}
          feedback={feedback}
          pending={security.isPending}
          onSubmit={security.confirm}
        />
      ),
      title: m.connectAppTitle
    };
  }
  return undefined;
}

function recoveryCodeSummary({ recoveryCodesRemaining, required }: MfaStatus, m: MfaMessages): string {
  if (recoveryCodesRemaining > 0) return formatMessage(m.recoveryCodesLeft, { count: recoveryCodesRemaining });
  if (required) return m.noRecoveryCodesRequired;
  return m.noRecoveryCodes;
}
