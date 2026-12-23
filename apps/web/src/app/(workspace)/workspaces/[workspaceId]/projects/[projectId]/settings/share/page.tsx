import { getMessages } from "#src/i18n/server.ts";
import { ApiError } from "@/services/http/api.ts";
import { listProjectShareLinks } from "@/services/project-sharing/api.ts";

import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { ProjectShareLinks } from "@/projects/_components/project-share-links.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.tabs.share };
}

export default async function ProjectSharePage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { client, workspace } = await loadProjectContext(workspaceId, projectId);
  const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId } as const;
  const s = (await getMessages()).workspacePages.project.share;
  const header = <SectionHeader description={s.description} title={s.title} />;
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
          <EmptyState title={s.adminRequiredTitle}>{s.adminRequiredDescription}</EmptyState>
        </Panel>
      </>
    );
  }
}
