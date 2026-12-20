import { ApiError } from "@/services/http/api.ts";
import { listProjectShareLinks } from "@/services/project-sharing/api.ts";

import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { ProjectShareLinks } from "@/projects/_components/project-share-links.tsx";

export const metadata: Metadata = { title: "공유" };

export default async function ProjectSharePage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { client, workspace } = await loadProjectContext(workspaceId, projectId);
  const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId } as const;
  const header = <SectionHeader description="링크만으로 이 프로젝트를 읽기 전용으로 보여 줍니다. 멤버 권한과는 따로 관리됩니다." title="공유 링크" />;
  try {
    const links = await listProjectShareLinks(client, { owner, projectId });
    return (
      <>
        {header}
        <ProjectShareLinks initialLinks={links.data.items} owner={owner} projectId={projectId} />
      </>
    );
  } catch (error) {
    // Share links are an admin capability; readers and writers see why instead of an error page.
    if (!(error instanceof ApiError && error.status === 403)) throw error;
    return (
      <>
        {header}
        <Panel>
          <EmptyState title="관리 권한이 필요합니다">공유 링크는 프로젝트 관리 권한이 있는 사람만 만들고 폐기할 수 있습니다. 프로젝트 관리자에게 요청하세요.</EmptyState>
        </Panel>
      </>
    );
  }
}
