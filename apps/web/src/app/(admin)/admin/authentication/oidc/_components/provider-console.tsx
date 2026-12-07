"use client";

import type { OidcProvider } from "@nuriteo/api-client";
import Link from "next/link";

import { formatIntegrationDate, IntegrationFacts, IntegrationList, IntegrationListItem, IntegrationStatus, IntegrationTechnicalDetails } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminAreaNotice, AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { CopyableValue } from "@/app/(admin)/admin/_components/copyable-value.tsx";
import { IntegrationCaDisclosure } from "@/app/(admin)/admin/_components/integration-ca-console.tsx";
import { SavedTextField } from "@/app/(admin)/admin/_components/saved-text-field.tsx";
import { useNewOidcProvider, useOidcProvider } from "@/app/(admin)/admin/authentication/oidc/_hooks/use-oidc-provider-console.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";

const listHref = "/admin/authentication/oidc";
const back = { href: listHref, label: "로그인 제공자" };

export function OidcProviderList({ providers }: { readonly providers: readonly OidcProvider[] }) {
  const createLink = <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>로그인 제공자 추가</Link>;
  return (
    <Page>
      <PageHeader
        title="로그인 제공자"
        description="회사 계정(SSO)으로 로그인할 수 있게 OIDC 서비스를 연결합니다."
        actions={providers.length === 0 ? undefined : createLink}
      />
      <Panel flush>
        {providers.length === 0 ? (
          <EmptyState title="아직 연결한 로그인 제공자가 없습니다" action={createLink}>
            지금은 이메일과 비밀번호로만 로그인합니다. Google Workspace, Okta, Keycloak처럼 OIDC를 지원하는 서비스를 연결할 수 있습니다.
          </EmptyState>
        ) : (
          <IntegrationList label="로그인 제공자 목록">
            {providers.map((provider) => (
              <IntegrationListItem
                href={`${listHref}/${provider.id}`}
                key={provider.id}
                meta={`${provider.issuer} · 연결된 계정 ${provider.linkedIdentityCount}개`}
                name={provider.displayName}
                state={provider.state}
              />
            ))}
          </IntegrationList>
        )}
      </Panel>
    </Page>
  );
}

export function NewOidcProvider() {
  const { busy, create, error } = useNewOidcProvider();
  return (
    <Page>
      <PageHeader back={back} title="로그인 제공자 추가" description="저장해도 로그인 화면에 바로 나타나지 않습니다. 다음 화면에서 연결을 확인한 뒤 활성화합니다." />
      <PageForm>
        <Panel>
          <form className="grid gap-5" onSubmit={create} aria-busy={busy}>
            <TextField label="이름" description="로그인 버튼에 표시됩니다. 예: 회사 계정" name="displayName" maxLength={200} required disabled={busy} />
            <TextField label="발급자 주소 (Issuer URL)" description="로그인 서비스의 OIDC 설정에서 확인할 수 있는 HTTPS 주소입니다." name="issuer" type="url" maxLength={2048} required disabled={busy} placeholder="https://id.example.com" />
            <TextField label="클라이언트 ID" description="로그인 서비스에 웹 애플리케이션을 등록하면 발급됩니다." name="clientId" maxLength={1024} required disabled={busy} autoComplete="off" />
            <TextField label="클라이언트 비밀키" description="저장한 뒤에는 다시 볼 수 없습니다." name="clientSecret" type="password" autoComplete="new-password" maxLength={4096} required disabled={busy} />
            {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>{busy ? "저장 중…" : "저장하고 계속"}</Button>
          </form>
        </Panel>
      </PageForm>
    </Page>
  );
}

export function OidcProviderDetail({ initialProvider }: { readonly initialProvider: OidcProvider }) {
  const screen = useOidcProvider(initialProvider);
  const { busy, callbackUrl, feedback, provider } = screen;
  const active = provider.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={provider.displayName} />
      <PageForm>
        <OidcProviderStatus {...screen} />

        <Panel title="연결 정보">
          {active ? (
            <IntegrationFacts items={[
              { label: "발급자 주소", value: provider.issuer },
              { label: "클라이언트 ID", value: provider.clientId },
              { label: "리디렉션 주소", value: callbackUrl }
            ]} />
          ) : (
            <form className="grid gap-5" onSubmit={screen.update}>
              <SavedTextField label="이름" name="displayName" savedValue={provider.displayName} required disabled={busy} />
              <SavedTextField label="클라이언트 ID" name="clientId" savedValue={provider.clientId} required disabled={busy} />
              <IntegrationFacts items={[{ label: "발급자 주소", value: provider.issuer }]} />
              <p className="m-0 text-sm text-muted-foreground">발급자 주소를 바꾸려면 로그인 제공자를 새로 추가하세요.</p>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>연결 정보 저장</Button>
            </form>
          )}
        </Panel>

        {active ? null : (
          <Panel title="비밀키 교체" description="로그인 서비스에서 비밀키를 새로 발급했을 때만 입력하세요.">
            <form className="grid gap-5" onSubmit={screen.rotate}>
              <TextField label="새 클라이언트 비밀키" description="저장한 뒤에는 다시 볼 수 없습니다." name="clientSecret" type="password" autoComplete="new-password" maxLength={4096} required disabled={busy} />
              <AdminAreaNotice area="secret" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>비밀키 교체</Button>
            </form>
          </Panel>
        )}

        <IntegrationCaDisclosure type="oidc" integrationId={provider.id} />
        <IntegrationTechnicalDetails items={[
          { label: "제공자 ID", value: provider.id },
          { label: "마지막 변경", value: formatIntegrationDate(provider.updatedAt) },
          { label: "설정 버전", value: provider.configVersion },
          { label: "비밀키 버전", value: provider.secretVersion }
        ]} />

        <Panel tone="danger" title="로그인 제공자 삭제" description="연결 정보와 저장된 비밀키가 삭제되며 되돌릴 수 없습니다.">
          <DeletionControl provider={provider} busy={busy} onDelete={() => screen.openDialog("delete")} />
          <AdminAreaNotice area="danger" feedback={feedback} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "disable"} title={`${provider.displayName} 로그인을 중단할까요?`}
        description={`로그인 화면에서 바로 사라집니다. 이 방법으로만 로그인하는 사용자는 다시 활성화할 때까지 로그인할 수 없습니다. 연결된 계정 ${provider.linkedIdentityCount}개의 정보는 유지됩니다.`}
        confirmLabel={busy ? "비활성화 중…" : "비활성화"} onCancel={screen.closeDialog} onConfirm={screen.disable}
      />
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "delete"} title={`${provider.displayName}을(를) 삭제할까요?`}
        description="연결 정보와 저장된 비밀키가 영구적으로 삭제됩니다. 다시 쓰려면 처음부터 등록해야 합니다."
        confirmLabel={busy ? "삭제 중…" : "로그인 제공자 삭제"} onCancel={screen.closeDialog} onConfirm={screen.remove}
      />
    </Page>
  );
}

function OidcProviderStatus({ activate, busy, callbackUrl, feedback, openDialog, provider }: ReturnType<typeof useOidcProvider>) {
  if (provider.state === "active") {
    return (
      <IntegrationStatus
        state="active"
        title="로그인 화면에 표시되고 있습니다"
        description={`이 제공자에 연결된 계정은 ${provider.linkedIdentityCount}개입니다. 연결 정보나 비밀키를 바꾸려면 먼저 비활성화하세요.`}
        actions={<Button disabled={busy} onClick={() => openDialog("disable")}>비활성화</Button>}
      >
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  return (
    <IntegrationStatus
      state="disabled"
      title="연결을 확인하면 사용할 수 있습니다"
      description="아래 주소를 로그인 서비스에 등록한 다음 연결을 확인하세요. 확인에 실패하면 로그인 화면은 바뀌지 않습니다."
      actions={<Button variant="primary" disabled={busy} onClick={activate}>연결 확인 후 활성화</Button>}
    >
      {callbackUrl === undefined ? null : <CopyableValue label="리디렉션 주소 (Redirect URI)" value={callbackUrl} />}
      <AdminAreaNotice area="status" feedback={feedback} />
    </IntegrationStatus>
  );
}

function DeletionControl({ busy, onDelete, provider }: { readonly busy: boolean; readonly onDelete: () => void; readonly provider: OidcProvider }) {
  if (provider.state === "active") return <p className="m-0 text-sm text-muted-foreground">먼저 비활성화해야 삭제할 수 있습니다.</p>;
  if (provider.linkedIdentityCount !== 0) return <p className="m-0 text-sm text-muted-foreground">연결된 계정이 {provider.linkedIdentityCount}개 있어 삭제할 수 없습니다. 각 사용자가 계정 설정에서 연결을 해제해야 합니다.</p>;
  return <Button className="justify-self-start max-[40rem]:w-full" variant="danger" disabled={busy} onClick={onDelete}>삭제</Button>;
}
