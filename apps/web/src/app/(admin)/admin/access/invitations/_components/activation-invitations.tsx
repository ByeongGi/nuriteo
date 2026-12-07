"use client";

import type { ActivationInvitation, ActivationInvitationCollection } from "@nuriteo/api-client";
import Link from "next/link";

import { AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { CopyableValue } from "@/app/(admin)/admin/_components/copyable-value.tsx";
import { useActivationInvitations, useNewActivationInvitation } from "@/app/(admin)/admin/access/invitations/_hooks/use-activation-invitations.ts";
import { Badge } from "@/components/ui/badge.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";

const listHref = "/admin/access/invitations";

const EXPIRATION_OPTIONS = [
  { value: "86400", label: "1일" },
  { value: "604800", label: "7일" },
  { value: "1209600", label: "14일" },
  { value: "2592000", label: "30일" }
] as const;

const INVITATION_STATUS: Record<ActivationInvitation["status"], { readonly label: string; readonly tone: "neutral" | "success" | "warning" }> = {
  pending: { label: "대기 중", tone: "warning" },
  accepted: { label: "가입 완료", tone: "success" },
  expired: { label: "만료됨", tone: "neutral" },
  revoked: { label: "취소됨", tone: "neutral" },
  superseded: { label: "다시 발급됨", tone: "neutral" }
};

const STATUS_OPTIONS = [
  { value: "all", label: "모든 상태" },
  ...(["pending", "accepted", "expired", "revoked", "superseded"] as const).map((value) => ({ value, label: INVITATION_STATUS[value].label }))
];

type InvitationScreen = ReturnType<typeof useActivationInvitations>;

export function ActivationInvitations({ initial }: { readonly initial: ActivationInvitationCollection }) {
  const screen = useActivationInvitations(initial);
  const { invitations, mutation, revokeTarget } = screen;
  const createLink = <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>사용자 초대하기</Link>;

  return (
    <Page>
      <PageHeader
        title="사용자 초대"
        description="초대받은 사람은 활성화 링크로 계정을 만듭니다."
        actions={invitations.length === 0 ? undefined : createLink}
      />
      {screen.oneTimeUrl === undefined ? null : (
        <Panel title="새 활성화 링크" description="지금만 볼 수 있습니다. 복사해서 초대한 사람에게 전달하세요. 이전 링크는 더 이상 쓸 수 없습니다." actions={<Button variant="ghost" onClick={screen.dismissOneTimeUrl}>닫기</Button>}>
          <CopyableValue label="활성화 링크" value={screen.oneTimeUrl} />
        </Panel>
      )}
      {screen.deliveryNotice === undefined ? null : <AdminNotice tone="success">{screen.deliveryNotice}</AdminNotice>}
      {screen.error === undefined ? null : <AdminNotice tone="danger">{screen.error}</AdminNotice>}

      {invitations.length === 0 ? (
        <Panel flush>
          <EmptyState title="아직 초대한 사용자가 없습니다" action={createLink}>이메일 주소만 있으면 초대할 수 있습니다.</EmptyState>
        </Panel>
      ) : <InvitationDirectory {...screen} />}
      <ConfirmationDialog
        busy={mutation.isPending}
        cancelLabel="돌아가기"
        confirmLabel={mutation.isPending ? "취소하는 중…" : "초대 취소"}
        description={`${revokeTarget?.email ?? ""}에 보낸 활성화 링크를 바로 쓸 수 없게 됩니다. 되돌릴 수 없지만 새로 초대할 수 있습니다.`}
        open={revokeTarget !== undefined}
        title="초대를 취소할까요?"
        onCancel={screen.closeRevoke}
        onConfirm={() => void screen.revoke()}
      />
    </Page>
  );
}

function InvitationDirectory(screen: InvitationScreen) {
  const { page, pageIndex, pageLoading, pages } = screen;
  const hasNextPage = pageIndex < pages.length - 1 || page.nextCursor !== null;
  const hasManyPages = pageIndex > 0 || hasNextPage;
  const searchLabel = hasManyPages ? "이 페이지에서 이메일 검색" : "이메일 검색";
  const nextLabel = pageLoading ? "불러오는 중…" : "다음";
  return (
    <>
      <div className="flex flex-wrap gap-3" role="search" aria-label="초대 검색">
        <SearchField className="min-w-0 flex-1 basis-64" label={searchLabel} placeholder={searchLabel} value={screen.query} onChange={screen.onQueryChange} />
        <SelectField className="w-40 max-[40rem]:w-full" label="초대 상태" labelHidden options={STATUS_OPTIONS} value={screen.statusFilter} onValueChange={(nextValue) => screen.setStatusFilter(nextValue as "all" | ActivationInvitation["status"])} />
      </div>
      <Panel flush footer={hasManyPages ? (
        <>
          <span>{pageIndex + 1}페이지</span>
          <nav className="flex gap-2" aria-label="사용자 초대 페이지 이동">
            <Button disabled={pageIndex === 0 || pageLoading} onClick={screen.previousPage}>이전</Button>
            <Button disabled={!hasNextPage || pageLoading} onClick={() => void screen.nextPage()}>{nextLabel}</Button>
          </nav>
        </>
      ) : undefined}>
        <InvitationRows {...screen} noMatchHint={hasManyPages ? "이 페이지에 있는 초대만 검색합니다. 다른 페이지도 확인해 보세요." : "이메일이나 상태를 바꿔 보세요."} />
      </Panel>
    </>
  );
}

function InvitationRows({ clearFilters, mutation, noMatchHint, openRevoke, reissue, visibleInvitations }: InvitationScreen & { readonly noMatchHint: string }) {
  if (visibleInvitations.length === 0) {
    return <EmptyState title="조건에 맞는 초대가 없습니다" action={<Button onClick={clearFilters}>검색 조건 지우기</Button>}>{noMatchHint}</EmptyState>;
  }
  return (
    <ul className="m-0 list-none divide-y divide-border p-0" aria-label="사용자 초대 내역">
      {visibleInvitations.map((invitation) => (
        <InvitationRow
          busy={mutation.isPending}
          invitation={invitation}
          key={invitation.id}
          onReissue={() => void reissue(invitation.id)}
          onRevoke={() => openRevoke(invitation)}
        />
      ))}
    </ul>
  );
}

function InvitationRow({ busy, invitation, onReissue, onRevoke }: {
  readonly busy: boolean;
  readonly invitation: ActivationInvitation;
  readonly onReissue: () => void;
  readonly onRevoke: () => void;
}) {
  const status = INVITATION_STATUS[invitation.status];
  const pending = invitation.status === "pending";
  return (
    <li className="flex min-h-18 flex-wrap items-center justify-between gap-3 px-5 py-3 max-[48rem]:px-4">
      <div className="grid min-w-0 gap-1">
        <span className="flex flex-wrap items-center gap-2 text-sm font-semibold [overflow-wrap:anywhere]">{invitation.email}<Badge size="sm" tone={status.tone} variant="status">{status.label}</Badge></span>
        {pending ? <span className="text-sm text-muted-foreground"><time dateTime={invitation.expires_at}>{formatExpiry(invitation.expires_at)}</time>까지 유효</span> : null}
      </div>
      {pending ? (
        <div className="flex gap-2">
          <Button aria-label={`${invitation.email} 링크 다시 발급`} disabled={busy} onClick={onReissue}>링크 다시 발급</Button>
          <Button aria-label={`${invitation.email} 초대 취소`} variant="ghost" disabled={busy} onClick={onRevoke}>초대 취소</Button>
        </div>
      ) : null}
    </li>
  );
}

export function NewActivationInvitation() {
  const invitation = useNewActivationInvitation();
  return (
    <Page>
      <PageHeader
        back={{ href: listHref, label: "사용자 초대" }}
        title="사용자 초대하기"
        description="메일 서버가 설정되어 있으면 활성화 링크를 이메일로 보냅니다. 아니면 링크를 직접 복사해 전달합니다."
      />
      <PageForm>
        {invitation.oneTimeUrl === undefined
          ? <InvitationForm {...invitation} />
          : <IssuedInvitation url={invitation.oneTimeUrl} onStartAnother={invitation.startAnother} />}
      </PageForm>
    </Page>
  );
}

function InvitationForm({ deliveryNotice, error, issue, mutation }: ReturnType<typeof useNewActivationInvitation>) {
  return (
    <Panel>
      <form className="grid gap-5" onSubmit={issue} aria-busy={mutation.isPending}>
        <TextField label="이메일" name="email" type="email" required maxLength={320} autoComplete="off" disabled={mutation.isPending} />
        <SelectField className="max-w-56" label="유효 기간" description="기간이 지나면 새로 초대해야 합니다." name="expiresInSeconds" defaultValue="604800" options={EXPIRATION_OPTIONS} required disabled={mutation.isPending} />
        {deliveryNotice === undefined ? null : <AdminNotice tone="success">{deliveryNotice}</AdminNotice>}
        {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
        <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={mutation.isPending}>{mutation.isPending ? "발급 중…" : "초대 발급"}</Button>
      </form>
    </Panel>
  );
}

function IssuedInvitation({ onStartAnother, url }: { readonly onStartAnother: () => void; readonly url: string }) {
  return (
    <Panel title="활성화 링크가 준비되었습니다" description="지금만 볼 수 있습니다. 복사해서 초대한 사람에게 전달하세요. 한 번만 사용할 수 있습니다.">
      <CopyableValue label="활성화 링크" value={url} />
      <div className="flex flex-wrap gap-2">
        <Button onClick={onStartAnother}>다른 사용자 초대</Button>
        <Link className={buttonVariants({ variant: "ghost" })} href={listHref}>초대 목록 보기</Link>
      </div>
    </Panel>
  );
}

function formatExpiry(value: string): string {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" }).format(new Date(value));
}
