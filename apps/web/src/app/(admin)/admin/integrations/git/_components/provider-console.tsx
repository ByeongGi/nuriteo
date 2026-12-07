"use client";

import type { GitProviderAdmin, GitProviderKind } from "@nuriteo/api-client";
import Link from "next/link";
import type { FormEvent, ReactNode } from "react";

import { formatIntegrationDate, IntegrationFacts, IntegrationList, IntegrationListItem, IntegrationStatus, IntegrationTechnicalDetails } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminAreaNotice, AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { IntegrationCaDisclosure } from "@/app/(admin)/admin/_components/integration-ca-console.tsx";
import { SavedTextField } from "@/app/(admin)/admin/_components/saved-text-field.tsx";
import { useGitProvider, useGitProviderForm, useNewGitProvider } from "@/app/(admin)/admin/integrations/git/_hooks/use-git-provider-console.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { CheckboxField } from "@/components/ui/checkbox.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField, TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";

const listHref = "/admin/integrations/git";
const back = { href: listHref, label: "Git 제공자" };

const PROVIDER_KIND_LABELS: Record<GitProviderKind, string> = {
  generic: "기타 Git 서버 (HTTPS)",
  github: "GitHub",
  github_enterprise: "GitHub Enterprise",
  gitlab: "GitLab",
  gitlab_self_managed: "자체 호스팅 GitLab"
};

const PROVIDER_KIND_OPTIONS = (["generic", "github", "github_enterprise", "gitlab", "gitlab_self_managed"] as const)
  .map((value) => ({ value, label: PROVIDER_KIND_LABELS[value] }));

const OFFICIAL_PROVIDER_PRESETS = {
  github: {
    apiBaseUrl: "https://api.github.com",
    host: "github.com",
    oauthAuthorizationUrl: "https://github.com/login/oauth/authorize",
    oauthTokenUrl: "https://github.com/login/oauth/access_token",
    port: 443
  },
  gitlab: {
    apiBaseUrl: "https://gitlab.com/api/v4",
    host: "gitlab.com",
    oauthAuthorizationUrl: "https://gitlab.com/oauth/authorize",
    oauthTokenUrl: "https://gitlab.com/oauth/token",
    port: 443
  }
} as const;

export function GitProviderList({ providers }: { readonly providers: readonly GitProviderAdmin[] }) {
  const createLink = <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>Git 제공자 추가</Link>;
  return (
    <Page>
      <PageHeader
        title="Git 제공자"
        description="프로젝트를 연결할 수 있는 Git 서비스를 관리합니다."
        actions={providers.length === 0 ? undefined : createLink}
      />
      <Panel flush>
        {providers.length === 0 ? (
          <EmptyState title="아직 연결한 Git 제공자가 없습니다" action={createLink}>
            GitHub, GitLab 또는 회사 Git 서버를 추가하면 사용자가 프로젝트를 원격 저장소에 연결할 수 있습니다.
          </EmptyState>
        ) : (
          <IntegrationList label="Git 제공자 목록">
            {providers.map((provider) => (
              <IntegrationListItem
                href={`${listHref}/${provider.id}`}
                key={provider.id}
                meta={`${PROVIDER_KIND_LABELS[provider.kind]} · ${serverAddress(provider)} · ${permissionLabel(provider)}`}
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

export function NewGitProvider() {
  const { busy, create, error } = useNewGitProvider();
  return (
    <Page>
      <PageHeader back={back} title="Git 제공자 추가" description="저장해도 프로젝트에 바로 나타나지 않습니다. 다음 화면에서 연결을 확인한 뒤 활성화합니다." />
      <PageForm>
        <Panel>
          <ProviderForm disabled={busy} onSubmit={create}>
            {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>{busy ? "저장 중…" : "저장하고 계속"}</Button>
          </ProviderForm>
        </Panel>
      </PageForm>
    </Page>
  );
}

export function GitProviderDetail({ initialProvider }: { readonly initialProvider: GitProviderAdmin }) {
  const screen = useGitProvider(initialProvider);
  const { busy, feedback, provider } = screen;
  const active = provider.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={provider.displayName} />
      <PageForm>
        {active ? (
          <IntegrationStatus
            state="active"
            title="프로젝트에서 사용할 수 있습니다"
            description={`마지막 연결 확인: ${formatIntegrationDate(provider.validatedAt)}. 연결 정보나 권한을 바꾸려면 먼저 비활성화하세요.`}
            actions={<Button disabled={busy} onClick={() => screen.openDialog("disable")}>비활성화</Button>}
          >
            <AdminAreaNotice area="status" feedback={feedback} />
          </IntegrationStatus>
        ) : (
          <IntegrationStatus
            state="disabled"
            title="연결을 확인하면 사용할 수 있습니다"
            description="저장된 정보로 서버에 실제로 연결해 봅니다. 성공하면 바로 활성화되고, 실패하면 아무것도 바뀌지 않습니다."
            actions={<Button variant="primary" disabled={busy} onClick={screen.activate}>연결 확인 후 활성화</Button>}
          >
            <AdminAreaNotice area="status" feedback={feedback} />
          </IntegrationStatus>
        )}

        <Panel title="연결 정보">
          {active ? (
            <IntegrationFacts items={[
              { label: "종류", value: PROVIDER_KIND_LABELS[provider.kind] },
              { label: "서버", value: serverAddress(provider) },
              { label: "API 주소", value: provider.apiBaseUrl },
              { label: "OAuth 클라이언트 ID", value: provider.oauthClientId ?? "사용하지 않음" },
              { label: "저장소 권한", value: permissionLabel(provider) }
            ]} />
          ) : (
            <ProviderForm provider={provider} disabled={busy} onSubmit={screen.update}>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>연결 정보 저장</Button>
            </ProviderForm>
          )}
        </Panel>

        <IntegrationCaDisclosure type="git_provider" integrationId={provider.id} />
        <IntegrationTechnicalDetails items={[
          { label: "제공자 ID", value: provider.id },
          { label: "설정 버전", value: provider.configVersion },
          { label: "마지막 연결 확인", value: formatIntegrationDate(provider.validatedAt) }
        ]} />

        <Panel tone="danger" title="Git 제공자 삭제" description="연결 정보와 등록한 사설 인증서가 삭제되며 되돌릴 수 없습니다.">
          {active
            ? <p className="m-0 text-sm text-muted-foreground">먼저 비활성화해야 삭제할 수 있습니다.</p>
            : <Button className="justify-self-start max-[40rem]:w-full" variant="danger" disabled={busy} onClick={() => screen.openDialog("delete")}>삭제</Button>}
          <AdminAreaNotice area="danger" feedback={feedback} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "disable"} title={`${provider.displayName} 연결을 중단할까요?`}
        description="이 제공자를 쓰는 프로젝트에서 원격 Git 작업이 중단될 수 있습니다. 연결 정보는 유지되며 다시 활성화할 수 있습니다."
        confirmLabel={busy ? "비활성화 중…" : "비활성화"} onCancel={screen.closeDialog} onConfirm={screen.disable}
      />
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "delete"} title={`${provider.displayName}을(를) 삭제할까요?`}
        description="연결 정보와 등록한 사설 인증서가 영구적으로 삭제됩니다. 다시 쓰려면 처음부터 등록해야 합니다."
        confirmLabel={busy ? "삭제 중…" : "Git 제공자 삭제"} onCancel={screen.closeDialog} onConfirm={screen.remove}
      />
    </Page>
  );
}

function ProviderForm({ children, disabled, onSubmit, provider }: {
  readonly children: ReactNode;
  readonly disabled: boolean;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  readonly provider?: GitProviderAdmin;
}) {
  const { kind, setKind } = useGitProviderForm(provider?.kind ?? "generic");
  return (
    <form className="grid gap-5" onSubmit={onSubmit} aria-busy={disabled}>
      <SavedTextField label="이름" description="프로젝트에서 Git을 연결할 때 표시됩니다." name="displayName" savedValue={provider?.displayName ?? ""} required maxLength={200} disabled={disabled} />
      {provider === undefined ? (
        <SelectField label="종류" name="kind" options={PROVIDER_KIND_OPTIONS} value={kind} disabled={disabled} onValueChange={(nextValue) => setKind(nextValue as GitProviderKind)} />
      ) : (
        <IntegrationFacts items={[{ label: "종류", value: PROVIDER_KIND_LABELS[kind] }, { label: "서버", value: serverAddress(provider) }]} />
      )}
      {kind === "github" || kind === "gitlab"
        ? <OfficialServiceFields disabled={disabled} preset={OFFICIAL_PROVIDER_PRESETS[kind]} provider={provider} serviceName={PROVIDER_KIND_LABELS[kind]} />
        : <CustomServerFields disabled={disabled} provider={provider} usesOAuth={kind !== "generic"} />}
      <fieldset className="m-0 grid min-w-0 gap-3 border-0 p-0">
        <legend className="mb-2 text-sm font-medium text-foreground">저장소 권한</legend>
        <CheckboxField name="allowsRead" label="읽기 허용" description="저장소 내용과 브랜치를 가져옵니다." defaultChecked={provider?.allowsRead ?? true} disabled={disabled} />
        <CheckboxField name="allowsWrite" label="쓰기 허용" description="커밋과 브랜치를 원격 저장소로 보냅니다. 읽기도 함께 허용해야 합니다." defaultChecked={provider?.allowsWrite ?? false} disabled={disabled} />
      </fieldset>
      {children}
    </form>
  );
}

function OfficialServiceFields({ disabled, preset, provider, serviceName }: {
  readonly disabled: boolean;
  readonly preset: (typeof OFFICIAL_PROVIDER_PRESETS)[keyof typeof OFFICIAL_PROVIDER_PRESETS];
  readonly provider: GitProviderAdmin | undefined;
  readonly serviceName: string;
}) {
  return (
    <>
      <input type="hidden" name="host" value={preset.host} />
      <input type="hidden" name="port" value={preset.port} />
      <input type="hidden" name="apiBaseUrl" value={preset.apiBaseUrl} />
      <input type="hidden" name="oauthAuthorizationUrl" value={preset.oauthAuthorizationUrl} />
      <input type="hidden" name="oauthTokenUrl" value={preset.oauthTokenUrl} />
      <SavedTextField label="OAuth 클라이언트 ID" description={`${serviceName}에 OAuth 앱을 등록하면 발급됩니다. 서버 주소는 ${preset.host}로 자동 설정됩니다.`} name="oauthClientId" savedValue={provider?.oauthClientId ?? ""} required maxLength={1024} disabled={disabled} />
    </>
  );
}

function CustomServerFields({ disabled, provider, usesOAuth }: {
  readonly disabled: boolean;
  readonly provider: GitProviderAdmin | undefined;
  readonly usesOAuth: boolean;
}) {
  return (
    <>
      {provider === undefined ? (
        <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-start gap-3">
          <TextField label="서버" description="https:// 없이 입력하세요." name="host" required maxLength={253} disabled={disabled} placeholder="git.example.com" />
          <TextField label="포트" name="port" type="number" min="1" max="65535" defaultValue="443" required disabled={disabled} />
        </div>
      ) : null}
      <SavedTextField label="API 주소" description="연결을 확인할 때 이 주소로 요청을 보냅니다." name="apiBaseUrl" type="url" savedValue={provider?.apiBaseUrl ?? ""} required maxLength={2048} disabled={disabled} placeholder="https://git.example.com/api" />
      {usesOAuth ? (
        <>
          <SavedTextField label="OAuth 클라이언트 ID" description="Git 서버에 OAuth 앱을 등록하면 발급됩니다." name="oauthClientId" savedValue={provider?.oauthClientId ?? ""} required maxLength={1024} disabled={disabled} />
          <SavedTextField label="OAuth 인증 주소" name="oauthAuthorizationUrl" type="url" savedValue={provider?.oauthAuthorizationUrl ?? ""} required maxLength={2048} disabled={disabled} placeholder="https://git.example.com/oauth/authorize" />
          <SavedTextField label="OAuth 토큰 주소" name="oauthTokenUrl" type="url" savedValue={provider?.oauthTokenUrl ?? ""} required maxLength={2048} disabled={disabled} placeholder="https://git.example.com/oauth/token" />
        </>
      ) : <p className="m-0 text-sm text-muted-foreground">각 사용자가 프로젝트에서 자신의 액세스 토큰을 입력해 연결합니다.</p>}
    </>
  );
}

function serverAddress(provider: GitProviderAdmin): string {
  return provider.port === 443 ? provider.host : `${provider.host}:${provider.port}`;
}

function permissionLabel(provider: GitProviderAdmin): string {
  if (provider.allowsWrite) return "읽기와 쓰기";
  return provider.allowsRead ? "읽기만" : "권한 없음";
}
