"use client";

import type { AccessToken, AccessTokenTarget, IssuedAccessToken } from "@nuriteo/api-client";
import type { ReactNode } from "react";

import { tokenConsoleStyles } from "@/app/(authenticated)/account/tokens/_components/token-console.styles.ts";
import { ACCESS_TOKEN_PRESET_LABELS, ACCESS_TOKEN_SCOPE_LABELS, TokenIssueForm } from "@/app/(authenticated)/account/tokens/_components/token-issue-form.tsx";
import { useAccessTokenConsole } from "@/app/(authenticated)/account/tokens/_hooks/use-token-console.ts";
import { accessTokenScopePresets } from "@/app/(authenticated)/account/tokens/_schema/access-token.ts";
import { SystemStateFeedback } from "@/app/_components/system-state-message.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SearchField } from "@/components/ui/search-field.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { SegmentedControl } from "@/components/ui/segmented-control.tsx";

export interface AccessTokenConsoleProps {
  /** The surrounding screen already names the tab. */
  readonly embedded?: boolean;
  readonly initialTokens: readonly AccessToken[];
  readonly target: AccessTokenTarget;
}

type TokenConsole = ReturnType<typeof useAccessTokenConsole>;

export function AccessTokenConsole({ embedded = false, initialTokens, target }: AccessTokenConsoleProps) {
  const tokenConsole = useAccessTokenConsole(initialTokens, target);
  const { feedback, isIssuing, isPending, issued, pendingAction } = tokenConsole;
  const message = <SystemStateFeedback feedback={feedback} />;
  const dialog = pendingAction?.action === "rotate" ? rotateDialog : revokeDialog;

  return (
    <>
      {embedded ? null : <SectionHeader title="개인 토큰" description="명령줄 도구나 자동화가 비밀번호 대신 쓰는 열쇠입니다. 토큰을 가진 사람은 내 이름으로 작업할 수 있습니다." />}
      {issued === undefined ? null : (
        <IssuedToken issued={issued} key={issued.token.id} message={message} onCopy={() => void tokenConsole.copyIssued()} onDismiss={tokenConsole.dismissIssued} />
      )}
      {isIssuing || issued !== undefined ? null : message}
      {isIssuing
        ? <TokenIssueForm feedback={message} pending={isPending} onCancel={tokenConsole.cancelIssuing} onSubmit={tokenConsole.issue} />
        : <TokenList tokenConsole={tokenConsole} />}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={isPending ? "처리 중…" : dialog.confirmLabel}
        description={`‘${pendingAction?.token.name ?? ""}’ ${dialog.description}`}
        open={pendingAction !== undefined}
        title={dialog.title}
        tone={dialog.tone}
        onCancel={() => tokenConsole.setPendingAction(undefined)}
        onConfirm={tokenConsole.confirmPendingAction}
      />
    </>
  );
}

const rotateDialog = {
  confirmLabel: "새 값 받기",
  description: "토큰의 지금 값은 바로 쓸 수 없게 됩니다. 새 값을 받아 이 토큰을 쓰던 곳에 모두 바꿔 넣으세요.",
  title: "토큰 값을 교체할까요?",
  tone: "primary"
} as const;

const revokeDialog = {
  confirmLabel: "토큰 폐기",
  description: "토큰을 쓰는 도구와 자동화가 바로 접근할 수 없게 됩니다. 폐기한 토큰은 되살릴 수 없습니다.",
  title: "토큰을 폐기할까요?",
  tone: "danger"
} as const;

function IssuedToken({ issued, message, onCopy, onDismiss }: Readonly<{
  issued: IssuedAccessToken;
  message: ReactNode;
  onCopy: () => void;
  onDismiss: () => void;
}>) {
  const styles = tokenConsoleStyles();
  return (
    <section className={styles.secret()} aria-labelledby="issued-token-title" aria-describedby="issued-token-description" ref={focusWhenShown} tabIndex={-1}>
      <div className={styles.secretHeading()}>
        <h2 className={styles.secretTitle()} id="issued-token-title">지금 토큰을 복사하세요</h2>
        <p className={styles.secretDescription()} id="issued-token-description">
          ‘{issued.token.name}’ 토큰은 <strong>지금 한 번만 표시됩니다.</strong> 이 화면을 벗어나면 토큰 값을 다시 확인할 수 없습니다.
        </p>
      </div>
      <code className={styles.secretCode()}>{issued.plaintext}</code>
      {message}
      <div className={styles.actions()}>
        <Button variant="primary" onClick={onCopy}>토큰 복사</Button>
        <Button onClick={onDismiss}>저장했으니 닫기</Button>
      </div>
    </section>
  );
}

function focusWhenShown(element: HTMLElement | null) {
  element?.focus();
}

function TokenList({ tokenConsole }: Readonly<{ tokenConsole: TokenConsole }>) {
  const styles = tokenConsoleStyles();
  const { activeTokens, isFiltering, isPending, issued, openIssuing, query, setPendingAction, setQuery, setStatusFilter, showFilters, statusFilter, tokens, visibleTokens } = tokenConsole;

  if (tokens.length === 0) {
    return (
      <Panel flush>
        <EmptyState title="아직 토큰이 없습니다" action={<Button variant="primary" onClick={openIssuing}>새 토큰 만들기</Button>}>
          명령줄 도구나 자동화에서 프로젝트에 접근해야 할 때 만드세요. 브라우저에서만 작업한다면 필요하지 않습니다.
        </EmptyState>
      </Panel>
    );
  }

  return (
    <Panel
      flush
      title="만든 토큰"
      description="더 이상 쓰지 않는 토큰은 폐기하세요."
      actions={issued === undefined ? <Button variant="primary" onClick={openIssuing}>새 토큰 만들기</Button> : undefined}
    >
      {showFilters ? (
        <div className={styles.toolbar()} role="group" aria-label="토큰 찾기">
          <SearchField label="토큰 검색" value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="토큰 이름 검색" />
          <SegmentedControl
            aria-label="토큰 상태"
            value={statusFilter}
            onValueChange={setStatusFilter}
            options={[
              { value: "all", label: `전체 ${tokens.length}` },
              { value: "active", label: `사용 중 ${activeTokens.length}` },
              { value: "expired", label: "만료됨" },
              { value: "revoked", label: "폐기됨" }
            ]}
          />
        </div>
      ) : null}
      {visibleTokens.length === 0 ? (
        <EmptyState title="조건에 맞는 토큰이 없습니다" action={<Button onClick={tokenConsole.clearFilters}>검색 조건 지우기</Button>}>다른 이름이나 상태로 찾아보세요.</EmptyState>
      ) : (
        <ul className={styles.list()} aria-busy={isFiltering}>
          {visibleTokens.map((token) => <TokenRow disabled={isPending} key={token.id} onAction={setPendingAction} token={token} />)}
        </ul>
      )}
    </Panel>
  );
}

function TokenRow({ disabled, onAction, token }: Readonly<{
  disabled: boolean;
  onAction: TokenConsole["setPendingAction"];
  token: AccessToken;
}>) {
  const styles = tokenConsoleStyles();
  return (
    <li className={styles.item()}>
      <div className={styles.itemCopy()}>
        <div className={styles.itemHeading()}><strong className={styles.itemTitle()}>{token.name}</strong><TokenStatus status={token.status} /></div>
        <span className={styles.itemMeta()}>{describeScopes(token.scopes)} · {describeExpiry(token)}</span>
        <span className={styles.itemMeta()}><code>{token.prefix}…</code> · {token.lastUsedAt === null ? "아직 사용하지 않음" : `마지막 사용 ${formatDate(token.lastUsedAt)}`}</span>
      </div>
      {token.status === "active" ? (
        <div className={styles.actions()}>
          <Button aria-label={`${token.name} 토큰 교체`} disabled={disabled} onClick={() => onAction({ action: "rotate", token })}>교체</Button>
          <Button aria-label={`${token.name} 토큰 폐기`} disabled={disabled} onClick={() => onAction({ action: "revoke", token })}>폐기</Button>
        </div>
      ) : null}
    </li>
  );
}

function TokenStatus({ status }: Readonly<{ status: AccessToken["status"] }>) {
  if (status === "revoked") return <Badge size="sm">폐기됨</Badge>;
  if (status === "expired") return <Badge size="sm" tone="warning" variant="status">만료됨</Badge>;
  return <Badge size="sm" tone="success" variant="status">사용 중</Badge>;
}

function describeScopes(scopes: AccessToken["scopes"]): string {
  if (scopes.length === 0) return "권한 없음";
  for (const [preset, presetScopes] of Object.entries(accessTokenScopePresets)) {
    if (presetScopes.length === scopes.length && presetScopes.every((scope) => scopes.includes(scope))) {
      return `${ACCESS_TOKEN_PRESET_LABELS[preset as keyof typeof accessTokenScopePresets]} 권한`;
    }
  }
  return scopes.map((scope) => ACCESS_TOKEN_SCOPE_LABELS[scope]).join(", ");
}

function describeExpiry({ expiresAt, revokedAt }: AccessToken): string {
  return revokedAt === null ? `${formatDate(expiresAt)} 만료` : `${formatDate(revokedAt)} 폐기`;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "long", timeZone: "Asia/Seoul" }).format(new Date(value));
}
