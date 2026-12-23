import { getMessages } from "#src/i18n/server.ts";
import { ApiError } from "@/services/http/api.ts";
import { listOrganizationMembers } from "@/services/organizations/api.ts";
import { listDirectProjectRoles } from "@/services/projects/api.ts";

import type { Metadata } from "next";

import { ProjectAccess } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/access/_components/project-access.tsx";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.access.title };
}

export default async function AccessSettingsPage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { client, project, workspace } = await loadProjectContext(workspaceId, projectId);
  const a = (await getMessages()).workspacePages.project.access;
  if (workspace.ownerType !== "organization") {
    return (
      <>
        <SectionHeader title={a.title} />
        <Panel>
          <EmptyState title={a.personalTitle}>{a.personalDescription}</EmptyState>
        </Panel>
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
    roleManagement = {
      grants: grants.data.items,
      members: members.data.items.map(({ displayName, role, userId }) => ({ displayName, role, userId }))
    };
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 403 && error.status !== 404)) throw error;
  }
  return (
    <>
      <SectionHeader description={a.description} title={a.title} />
      {roleManagement === undefined ? (
        <Panel>
          <EmptyState title={a.hiddenTitle}>{a.hiddenDescription}</EmptyState>
        </Panel>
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
