"use client";

import type { OidcIdentity } from "@nuriteo/api-client";

import { identityConnectionsStyles } from "@/app/(authenticated)/account/identities/_components/identity-connections.styles.ts";
import { useIdentityConnections } from "@/app/(authenticated)/account/identities/_hooks/use-identity-connections.ts";
import { SystemStateFeedback } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";

export function IdentityConnections({ initialIdentities }: { readonly initialIdentities: readonly OidcIdentity[] }) {
  const styles = identityConnectionsStyles();
  const {
    cancelUnlink,
    confirmUnlink,
    identities,
    isPending,
    message,
    pendingIdentity,
    requestUnlink
  } = useIdentityConnections(initialIdentities);

  return (
    <>
      <SectionHeader title="연결된 로그인" description="NURITEO에 로그인할 때 쓰는 회사 계정입니다." />
      <SystemStateFeedback feedback={message} />
      {identities.length === 0 ? (
        <Panel flush>
          <EmptyState title="연결된 회사 계정이 없습니다">지금은 이메일과 비밀번호로 로그인합니다. 로그인 화면에 회사 계정 버튼이 있다면, 그 버튼으로 로그인한 뒤 여기에서 확인할 수 있습니다.</EmptyState>
        </Panel>
      ) : (
        <Panel flush footer="마지막 남은 로그인 방법은 해제할 수 없습니다.">
          <ul className={styles.list()}>
            {identities.map((identity) => (
              <li className={styles.item()} key={identity.providerId}>
                <div className={styles.copy()}>
                  <strong className={styles.name()}>{identity.providerDisplayName}</strong>
                  <span className={styles.meta()}>{identityHistory(identity)}</span>
                </div>
                <Button aria-label={`${identity.providerDisplayName} 연결 해제`} disabled={isPending} onClick={() => requestUnlink(identity)}>연결 해제</Button>
              </li>
            ))}
          </ul>
        </Panel>
      )}
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={isPending ? "해제 중…" : "연결 해제"}
        description={`${pendingIdentity?.providerDisplayName ?? "이 회사"} 계정으로는 더 이상 로그인할 수 없습니다. 이메일과 비밀번호 같은 다른 로그인 방법이 있는지 먼저 확인하세요. 프로젝트와 파일은 그대로 남습니다.`}
        open={pendingIdentity !== undefined}
        title="회사 계정 연결을 해제할까요?"
        onCancel={cancelUnlink}
        onConfirm={confirmUnlink}
      />
    </>
  );
}

function identityHistory(identity: OidcIdentity): string {
  const linked = `${formatDate(identity.linkedAt)} 연결`;
  if (identity.lastAuthenticatedAt === null) return `${linked} · 아직 로그인에 쓰지 않음`;
  return `${linked} · 마지막 로그인 ${formatDate(identity.lastAuthenticatedAt)}`;
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "long", timeZone: "Asia/Seoul" }).format(new Date(value));
}
