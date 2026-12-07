"use client";

import type { MfaPolicy, MfaPolicyImpact, MfaPolicyMode, MfaResetTarget } from "@nuriteo/api-client";
import Link from "next/link";

import { IntegrationFacts } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminNotice, AdminResultNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { useMfaPolicyEditor } from "@/app/(admin)/admin/_hooks/use-mfa-policy-editor.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { NumberField } from "@/components/ui/number-field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { RadioCardGroup } from "@/components/ui/radio-group.tsx";

const POLICY_OPTIONS: readonly { readonly value: MfaPolicyMode; readonly label: string; readonly description: string }[] = [
  { value: "off", label: "사용자 선택", description: "각 사용자가 직접 켜고 끕니다." },
  { value: "administrators", label: "관리자만 필수", description: "비밀번호로 로그인하는 관리자는 반드시 등록해야 합니다." },
  { value: "all_local_users", label: "모든 로컬 사용자 필수", description: "비밀번호로 로그인하는 모든 사용자가 반드시 등록해야 합니다." }
];

type MfaScreen = ReturnType<typeof useMfaPolicyEditor>;

export function MfaPolicyEditor({ initial, view = "policy" }: { readonly initial: MfaPolicy; readonly view?: "policy" | "reset" }) {
  const screen = useMfaPolicyEditor(initial);
  return (
    <Page>
      {view === "policy" ? <PolicyView {...screen} /> : null}
      {view === "reset" ? <ResetView {...screen} /> : null}
    </Page>
  );
}

function PolicyView({ changeGraceDays, changeMode, feedback, graceDays, impact, mode, mutation, policy, preview, previewIsCurrent, refresh, save }: MfaScreen) {
  const busy = mutation.isPending;
  return (
    <>
      <PageHeader
        title="2단계 인증 정책"
        description="비밀번호로 로그인하는 사용자 중 누가 인증 앱(MFA)을 반드시 등록해야 하는지 정합니다. 로그인 제공자만 쓰는 계정에는 적용되지 않습니다."
      />
      <PageForm>
        <Panel>
          <form className="grid gap-6" onSubmit={save} aria-busy={busy}>
            <RadioCardGroup
              label="2단계 인증이 필수인 사용자"
              name="mode"
              options={POLICY_OPTIONS.map((option) => ({ ...option, label: <PolicyOptionLabel current={option.value === policy.mode} label={option.label} /> }))}
              value={mode}
              disabled={busy}
              onValueChange={changeMode}
            />
            {mode === "off" ? null : (
              <NumberField className="max-w-56" label="등록 유예 기간(일)" min={0} max={30} step={1} value={graceDays} disabled={busy} description="이 기간 안에 등록하지 않으면 등록할 때까지 사용이 제한됩니다." onValueChange={changeGraceDays} />
            )}
            {previewIsCurrent && impact !== undefined
              ? <PolicyImpact busy={busy} impact={impact} />
              : <PolicyPreview busy={busy} onPreview={preview} />}
          </form>
        </Panel>
        <AdminResultNotice result={feedback} action={feedback?.reconcile ? <Button onClick={refresh}>최신 상태 불러오기</Button> : undefined} />
      </PageForm>
    </>
  );
}

function PolicyPreview({ busy, onPreview }: { readonly busy: boolean; readonly onPreview: () => void }) {
  return (
    <div className="grid gap-3">
      <p className="m-0 text-sm text-muted-foreground">적용하기 전에 영향받는 사용자를 먼저 보여 줍니다. 아직 아무것도 바뀌지 않습니다.</p>
      <Button className="justify-self-start max-[40rem]:w-full" variant="primary" onClick={onPreview} disabled={busy}>{busy ? "검토 중…" : "영향 검토"}</Button>
    </div>
  );
}

function PolicyOptionLabel({ current, label }: { readonly current: boolean; readonly label: string }) {
  if (!current) return label;
  return <span className="flex flex-wrap items-center gap-2">{label}<Badge size="sm" variant="status">현재 정책</Badge></span>;
}

function PolicyImpact({ busy, impact }: { readonly busy: boolean; readonly impact: MfaPolicyImpact }) {
  // The server rejects a required policy until one local administrator can pass it.
  const blocked = impact.mode !== "off" && impact.enrolledLocalAdministrators === 0;
  return (
    <section aria-labelledby="mfa-impact-title" className="grid gap-4 border-t border-border pt-6 outline-none" ref={focusOnMount} tabIndex={-1}>
      <h2 className="m-0 text-base font-semibold" id="mfa-impact-title">적용하면 이렇게 바뀝니다</h2>
      {impact.mode === "off" ? (
        <p className="m-0 text-sm text-muted-foreground">아무에게도 등록을 요구하지 않습니다. 사용이 제한된 사용자는 바로 다시 사용할 수 있고, 이미 등록한 2단계 인증은 그대로 유지됩니다.</p>
      ) : (
        <IntegrationFacts items={[
          { label: "필수 대상", value: `${impact.affectedUsers}명` },
          { label: "아직 등록하지 않은 사용자", value: `${impact.unenrolledUsers}명` },
          { label: "즉시 사용이 제한되는 사용자", value: `${impact.immediatelyRestrictedUsers}명` },
          { label: "등록을 마친 로컬 관리자", value: `${impact.enrolledLocalAdministrators}명` }
        ]} />
      )}
      {blocked ? (
        <AdminNotice tone="warning" action={<Link className={buttonVariants({ variant: "primary" })} href="/account/security">내 2단계 인증 등록</Link>}>
          아직 적용할 수 없습니다. 모두 잠기는 일을 막기 위해 활성 로컬 관리자 중 한 명 이상이 먼저 2단계 인증을 등록해야 합니다.
        </AdminNotice>
      ) : null}
      {impact.immediatelyRestrictedUsers > 0 && !blocked ? <AdminNotice tone="warning">유예 기간이 0일이라 {impact.immediatelyRestrictedUsers}명은 적용 즉시 2단계 인증을 등록해야 계속 사용할 수 있습니다.</AdminNotice> : null}
      {blocked ? null : <ApplyPolicy busy={busy} />}
    </section>
  );
}

function ApplyPolicy({ busy }: { readonly busy: boolean }) {
  return <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>{busy ? "적용 중…" : "정책 적용"}</Button>;
}

function focusOnMount(node: HTMLElement | null) {
  node?.focus();
}

function ResetView({ closeReset, feedback, mutation, reset, search, selectTarget, selectedTarget, targets }: MfaScreen) {
  const busy = mutation.isPending;
  return (
    <>
      <PageHeader title="접근 복구" description="인증 앱과 복구 코드를 모두 잃은 사용자의 2단계 인증을 초기화합니다." />
      <PageForm>
        <Panel>
          <form className="flex items-start gap-3 max-[40rem]:grid min-[40.0625rem]:[&>[data-slot=button]]:mt-[1.5625rem]" onSubmit={search} role="search" aria-busy={busy}>
            <TextField className="flex-1" label="이메일 또는 표시 이름으로 찾기" name="query" required minLength={2} maxLength={200} autoComplete="off" />
            <Button type="submit" variant="primary" disabled={busy}>사용자 검색</Button>
          </form>
          <p className="m-0 text-sm text-muted-foreground">초기화하기 전에 전화나 대면으로 본인이 맞는지 확인하세요.</p>
        </Panel>
        <AdminResultNotice result={feedback} />
        {targets === undefined ? null : <Panel flush><ResetTargets busy={busy} targets={targets} onSelect={selectTarget} /></Panel>}
      </PageForm>
      <ConfirmationDialog
        busy={busy}
        open={selectedTarget !== undefined}
        title="2단계 인증을 초기화할까요?"
        description={`${selectedTarget?.displayName ?? ""} (${selectedTarget?.email ?? ""}) 사용자의 인증 앱 등록, 복구 코드와 모든 활성 세션이 폐기됩니다. 모든 기기에서 로그아웃되며 되돌릴 수 없습니다.`}
        confirmLabel={busy ? "초기화 중…" : "2단계 인증 초기화"}
        onCancel={closeReset}
        onConfirm={() => void reset()}
      />
    </>
  );
}

function ResetTargets({ busy, onSelect, targets }: {
  readonly busy: boolean;
  readonly onSelect: (target: MfaResetTarget) => void;
  readonly targets: readonly MfaResetTarget[];
}) {
  if (targets.length === 0) {
    return <EmptyState title="초기화할 수 있는 사용자가 없습니다">2단계 인증을 등록한 활성 사용자만 검색됩니다. 내 계정은 여기에서 초기화할 수 없습니다.</EmptyState>;
  }
  return (
    <ul aria-label="검색 결과" className="m-0 list-none divide-y divide-border p-0">
      {targets.map((target) => (
        <li className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 max-[48rem]:px-4" key={target.credentialGeneration}>
          <span className="grid min-w-0 gap-0.5 text-sm [overflow-wrap:anywhere]"><strong className="font-semibold">{target.displayName}</strong><span className="text-muted-foreground">{target.email}</span></span>
          <Button aria-label={`${target.displayName} 2단계 인증 초기화`} disabled={busy} onClick={() => onSelect(target)}>초기화</Button>
        </li>
      ))}
    </ul>
  );
}
