"use client";

import type { RegistryConfiguration, RegistryConnection, RegistryScopeRoute } from "@nuriteo/api-client";
import Link from "next/link";

import { formatIntegrationDate, IntegrationFacts, IntegrationList, IntegrationListItem, IntegrationStatus, IntegrationTechnicalDetails } from "@/app/(admin)/admin/_components/admin-integration-detail.tsx";
import { AdminAreaNotice, AdminNotice } from "@/app/(admin)/admin/_components/admin-notice.tsx";
import { IntegrationCaDisclosure } from "@/app/(admin)/admin/_components/integration-ca-console.tsx";
import { SavedTextField } from "@/app/(admin)/admin/_components/saved-text-field.tsx";
import { useNewRegistry, useRegistry } from "@/app/(admin)/admin/integrations/registries/_hooks/use-registry-console.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";

const listHref = "/admin/integrations/registries";
const back = { href: listHref, label: "패키지 저장소" };

export function RegistryList({ configuration }: { readonly configuration: RegistryConfiguration }) {
  const registries = configuration.items;
  const missingDefault = registries.some((registry) => registry.state === "active") && !registries.some((registry) => registry.isDefault);
  const createLink = <Link className={buttonVariants({ variant: "primary" })} href={`${listHref}/new`}>패키지 저장소 추가</Link>;
  return (
    <Page>
      <PageHeader
        title="패키지 저장소"
        description="프로젝트가 npm 패키지를 받아 올 저장소를 관리합니다."
        actions={registries.length === 0 ? undefined : createLink}
      />
      {missingDefault ? <AdminNotice tone="warning">기본 저장소가 없습니다. 스코프를 연결하지 않은 패키지는 받을 수 없으니 사용 중인 저장소 하나를 기본 저장소로 지정하세요.</AdminNotice> : null}
      <Panel flush>
        {registries.length === 0 ? (
          <EmptyState title="아직 연결한 패키지 저장소가 없습니다" action={createLink}>
            npm과 호환되는 저장소를 추가하면 회사 내부 패키지를 프로젝트에서 설치할 수 있습니다.
          </EmptyState>
        ) : (
          <IntegrationList label="패키지 저장소 목록">
            {registries.map((registry) => (
              <IntegrationListItem
                href={`${listHref}/${registry.id}`}
                key={registry.id}
                meta={registryMeta(registry, configuration.scopes)}
                name={registry.displayName}
                state={registry.state}
              />
            ))}
          </IntegrationList>
        )}
      </Panel>
    </Page>
  );
}

export function NewRegistry() {
  const { busy, create, error } = useNewRegistry();
  return (
    <Page>
      <PageHeader back={back} title="패키지 저장소 추가" description="저장해도 바로 사용되지 않습니다. 다음 화면에서 연결을 확인한 뒤 활성화합니다." />
      <PageForm>
        <Panel>
          <form className="grid gap-5" onSubmit={create} aria-busy={busy}>
            <TextField label="이름" description="관리자 화면에서 저장소를 구분하는 이름입니다." name="displayName" maxLength={200} required disabled={busy} />
            <TextField label="저장소 주소" description="npm과 호환되는 저장소의 HTTPS 주소입니다." name="baseUrl" type="url" maxLength={2048} required disabled={busy} placeholder="https://registry.example.com" />
            <TextField label="접근 토큰" description="이 서비스 전용으로 발급한 토큰을 권장합니다. 저장한 뒤에는 다시 볼 수 없습니다." name="token" type="password" autoComplete="new-password" maxLength={4096} required disabled={busy} />
            {error === undefined ? null : <AdminNotice tone="danger">{error}</AdminNotice>}
            <Button className="justify-self-start max-[40rem]:w-full" type="submit" variant="primary" disabled={busy}>{busy ? "저장 중…" : "저장하고 계속"}</Button>
          </form>
        </Panel>
      </PageForm>
    </Page>
  );
}

export function RegistryDetail({ initialRegistry, initialScopes }: {
  readonly initialRegistry: RegistryConnection;
  readonly initialScopes: readonly RegistryScopeRoute[];
}) {
  const screen = useRegistry(initialRegistry, initialScopes);
  const { busy, feedback, registry, scopes } = screen;
  const active = registry.state === "active";
  return (
    <Page aria-busy={busy}>
      <PageHeader back={back} title={registry.displayName} />
      <PageForm>
        <RegistryStatus {...screen} />
        {active || scopes.length > 0 ? <RegistryScopes {...screen} /> : null}

        <Panel title="연결 정보">
          {active ? (
            <IntegrationFacts items={[
              { label: "저장소 주소", value: registry.baseUrl },
              { label: "마지막 연결 확인", value: formatIntegrationDate(registry.validatedAt) }
            ]} />
          ) : (
            <form className="grid gap-5" onSubmit={screen.rename}>
              <SavedTextField label="이름" name="displayName" savedValue={registry.displayName} maxLength={200} required disabled={busy} />
              <IntegrationFacts items={[{ label: "저장소 주소", value: registry.baseUrl }]} />
              <p className="m-0 text-sm text-muted-foreground">주소를 바꾸려면 패키지 저장소를 새로 추가하세요.</p>
              <AdminAreaNotice area="details" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>이름 저장</Button>
            </form>
          )}
        </Panel>

        {active ? null : (
          <Panel title="접근 토큰 교체" description="저장소에서 토큰을 새로 발급했을 때만 입력하세요.">
            <form className="grid gap-5" onSubmit={screen.rotate}>
              <TextField label="새 접근 토큰" description="저장한 뒤에는 다시 볼 수 없습니다." name="token" type="password" autoComplete="new-password" maxLength={4096} required disabled={busy} />
              <AdminAreaNotice area="token" feedback={feedback} />
              <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>토큰 교체</Button>
            </form>
          </Panel>
        )}

        <IntegrationCaDisclosure type="registry" integrationId={registry.id} />
        <IntegrationTechnicalDetails items={[
          { label: "저장소 ID", value: registry.id },
          { label: "마지막 연결 확인", value: formatIntegrationDate(registry.validatedAt) },
          { label: "설정 버전", value: registry.configVersion },
          { label: "토큰 버전", value: registry.credentialVersion }
        ]} />

        <Panel tone="danger" title="패키지 저장소 삭제" description="연결 정보, 접근 토큰과 스코프 연결이 삭제되며 되돌릴 수 없습니다.">
          {active
            ? <p className="m-0 text-sm text-muted-foreground">먼저 비활성화해야 삭제할 수 있습니다.</p>
            : <Button className="justify-self-start max-[40rem]:w-full" variant="danger" disabled={busy} onClick={() => screen.openDialog("delete")}>삭제</Button>}
          <AdminAreaNotice area="danger" feedback={feedback} />
        </Panel>
      </PageForm>
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "disable"} title={`${registry.displayName} 사용을 중단할까요?`}
        description={disableConsequence(registry, scopes)}
        confirmLabel={busy ? "비활성화 중…" : "비활성화"} onCancel={screen.closeDialog} onConfirm={screen.disable}
      />
      <ConfirmationDialog
        busy={busy} open={screen.dialog === "delete"} title={`${registry.displayName}을(를) 삭제할까요?`}
        description={`연결 정보, 접근 토큰과 스코프 연결 ${scopes.length}개가 영구적으로 삭제됩니다. 다시 쓰려면 처음부터 등록해야 합니다.`}
        confirmLabel={busy ? "삭제 중…" : "패키지 저장소 삭제"} onCancel={screen.closeDialog} onConfirm={screen.remove}
      />
    </Page>
  );
}

function RegistryStatus({ activate, busy, feedback, openDialog, registry, setDefault }: ReturnType<typeof useRegistry>) {
  if (registry.state !== "active") {
    return (
      <IntegrationStatus
        state="disabled"
        title="연결을 확인하면 사용할 수 있습니다"
        description="저장된 주소와 토큰으로 실제로 연결해 봅니다. 성공하면 바로 활성화되고, 실패하면 아무것도 바뀌지 않습니다."
        actions={<Button variant="primary" disabled={busy} onClick={activate}>연결 확인 후 활성화</Button>}
      >
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  const disableButton = <Button disabled={busy} onClick={() => openDialog("disable")}>비활성화</Button>;
  if (registry.isDefault) {
    return (
      <IntegrationStatus
        state="active"
        title="기본 저장소로 사용 중입니다"
        description="스코프를 따로 연결하지 않은 모든 패키지를 이 저장소에서 받습니다. 이름이나 토큰을 바꾸려면 먼저 비활성화하세요."
        actions={disableButton}
      >
        <AdminAreaNotice area="status" feedback={feedback} />
      </IntegrationStatus>
    );
  }
  return (
    <IntegrationStatus
      state="active"
      title="연결한 스코프에 사용 중입니다"
      description="아래에 연결한 스코프의 패키지만 이 저장소에서 받습니다. 이름이나 토큰을 바꾸려면 먼저 비활성화하세요."
      actions={<><Button disabled={busy} onClick={setDefault}>기본 저장소로 지정</Button>{disableButton}</>}
    >
      <AdminAreaNotice area="status" feedback={feedback} />
    </IntegrationStatus>
  );
}

function RegistryScopes({ busy, feedback, mapScope, registry, scopes }: ReturnType<typeof useRegistry>) {
  return (
    <Panel title="연결한 스코프" description="@company/button처럼 스코프가 붙은 패키지를 이 저장소에서만 받습니다. 저장소에 문제가 생겨도 다른 저장소에서 대신 받지 않습니다.">
      {scopes.length === 0 ? null : (
        <ul aria-label="연결한 스코프 목록" className="m-0 grid list-none divide-y divide-border p-0">
          {scopes.map((route) => <li className="py-2.5 font-mono text-sm first:pt-0 last:pb-0" key={route.scope}>{route.scope}</li>)}
        </ul>
      )}
      {registry.state === "active" ? (
        <form className="grid gap-5" onSubmit={mapScope}>
          <TextField label="추가할 스코프" description="다른 저장소에 연결된 스코프를 입력하면 이 저장소로 옮겨집니다." name="scope" placeholder="@company" maxLength={65} required disabled={busy} autoComplete="off" />
          <AdminAreaNotice area="scopes" feedback={feedback} />
          <Button className="justify-self-start max-[40rem]:w-full" type="submit" disabled={busy}>스코프 연결</Button>
        </form>
      ) : <AdminNotice tone="warning">저장소가 비활성이라 이 스코프의 패키지를 받을 수 없습니다.</AdminNotice>}
    </Panel>
  );
}

function registryMeta(registry: RegistryConnection, routes: readonly RegistryScopeRoute[]): string {
  const scopes = routes.filter((route) => route.connectionId === registry.id).map((route) => route.scope);
  return [registry.isDefault ? "기본 저장소" : undefined, registry.baseUrl, scopes.length === 0 ? undefined : scopes.join(", ")]
    .filter((part) => part !== undefined)
    .join(" · ");
}

function disableConsequence(registry: RegistryConnection, scopes: readonly RegistryScopeRoute[]): string {
  const scopeText = scopes.length === 0 ? "" : `${scopes.map((route) => route.scope).join(", ")} 패키지를 바로 받을 수 없게 됩니다. `;
  const defaultText = registry.isDefault ? "기본 저장소 지정도 해제되어 다시 활성화한 뒤 새로 지정해야 합니다. " : "";
  return `${scopeText}${defaultText}연결 정보와 토큰은 유지되며 다시 활성화할 수 있습니다.`;
}
