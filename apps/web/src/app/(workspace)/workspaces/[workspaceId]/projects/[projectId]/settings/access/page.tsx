import { ApiError } from "@/services/http/api.ts";
import { listOrganizationMembers } from "@/services/organizations/api.ts";
import { listDirectProjectRoles } from "@/services/projects/api.ts";

import type { Metadata } from "next";

import { ProjectAccess } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/access/_components/project-access.tsx";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export const metadata: Metadata = { title: "프로젝트 접근 권한" };

export default async function AccessSettingsPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { client, project, workspace } = await loadProjectContext(workspaceId, projectId);
  if (workspace.ownerType !== "organization") {
    return (
      <>
        <SectionHeader title="접근 권한" />
        <Panel><EmptyState title="나만 볼 수 있는 프로젝트입니다">개인 워크스페이스의 프로젝트는 공유할 수 없습니다. 함께 작업하려면 공유 워크스페이스에 프로젝트를 만드세요.</EmptyState></Panel>
      </>
    );
  }
  let roleManagement;
  try {
    const owner = { ownerType: "organization", ownerId: workspace.ownerId } as const;
    const [grants, members] = await Promise.all([
      listDirectProjectRoles(client, { owner, projectId, pageSize: 100 }),
      listOrganizationMembers(client, workspace.ownerId)
    ]);
    roleManagement = { grants: grants.data.items, members: members.data.items.map(({ displayName, role, userId }) => ({ displayName, role, userId })) };
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 403 && error.status !== 404)) throw error;
  }
  return (
    <>
      <SectionHeader description="이 프로젝트를 누가 열고 편집할 수 있는지 정합니다. 소유자는 항상 관리할 수 있습니다." title="접근 권한" />
      {roleManagement === undefined ? (
        <Panel><EmptyState title="권한을 볼 수 없습니다">프로젝트 권한은 워크스페이스 소유자만 확인하고 바꿀 수 있습니다. 필요한 권한이 있다면 소유자에게 요청하세요.</EmptyState></Panel>
      ) : (
        <ProjectAccess
          initialEtag={project.etag}
          initialGrants={roleManagement.grants}
          key={`${project.data.id}:${project.data.version}:access`}
          members={roleManagement.members}
          organizationId={workspace.ownerId}
          projectId={projectId}
          workspaceId={workspaceId}
        />
      )}
    </>
  );
}
