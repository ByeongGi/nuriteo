import { getOrganization } from "@/services/organizations/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";
import type { Workspace } from "@nuriteo/api-client";

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import { canOfferOwnerActions } from "@/app/(workspace)/_utils/can-offer-owner-actions.ts";
import { WorkspaceNameForm } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_components/workspace-name-form.tsx";
import { Badge } from "#src/components/ui/badge.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "워크스페이스 설정" };

type ServerClient = Awaited<ReturnType<typeof createServerApiClient>>;

export default async function WorkspaceSettingsPage({ params }: { readonly params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;
  const client = await createServerApiClient();
  const workspaces = (await getCurrentWorkspaces(client)).data.workspaces;
  const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
  if (workspace === undefined) redirect("/workspaces");

  return (
    <Page>
      <PageHeader title="워크스페이스 설정" />
      <PageForm>
        {workspace.ownerType === "organization"
          ? <OrganizationSettings client={client} workspace={workspace} />
          : <PersonalSettings workspace={workspace} />}
        <TechnicalDetails items={[{ label: "워크스페이스 ID (API 요청에 사용)", value: workspace.storageScopeId }]} />
      </PageForm>
    </Page>
  );
}

function PersonalSettings({ workspace }: Readonly<{ workspace: Workspace }>) {
  return (
    <Panel description="내 계정과 함께 만들어진 공간입니다. 나만 열 수 있고 다른 사람을 초대할 수 없습니다." title={`${workspace.displayLabel} 개인 워크스페이스`}>
      <p className="m-0 text-sm text-foreground">다른 사람과 함께 작업하려면 공유 워크스페이스를 만드세요.</p>
      <Link className={buttonVariants({ className: "justify-self-start" })} href="/workspaces/new/organization">공유 워크스페이스 만들기</Link>
    </Panel>
  );
}

async function OrganizationSettings({ client, workspace }: Readonly<{ client: ServerClient; workspace: Workspace }>) {
  const [organization, canRename] = await Promise.all([
    getOrganization(client, workspace.ownerId),
    canOfferOwnerActions(client, workspace.ownerId)
  ]);
  const base = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  return (
    <>
      {canRename ? <WorkspaceNameForm etag={organization.etag} organization={organization.data} /> : (
        <Panel description={`워크스페이스 주소 ${organization.data.slug}`} title={organization.data.displayName}>
          <p className="m-0 text-sm text-foreground">워크스페이스 이름은 소유자가 바꿀 수 있습니다.</p>
        </Panel>
      )}
      {organization.data.status === "archived" ? <Badge className="justify-self-start" tone="warning" variant="status">보관된 워크스페이스</Badge> : null}
      <Panel
        actions={<Link className={buttonVariants()} href={`${base}/members`}>멤버 보기</Link>}
        description="초대된 멤버만 이 워크스페이스를 열 수 있습니다."
        title="접근할 수 있는 사람"
      >
        <p className="m-0 text-sm text-foreground">멤버별로 볼 수 있는 프로젝트는 각 프로젝트의 접근 권한이나 팀에서 정합니다.</p>
      </Panel>
    </>
  );
}
