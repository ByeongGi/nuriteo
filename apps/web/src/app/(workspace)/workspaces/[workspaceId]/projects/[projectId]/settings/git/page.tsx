import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { PageForm } from "#src/components/ui/page.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { ProjectGitPanel } from "@/projects/_components/project-git-panel.tsx";

export const metadata: Metadata = { title: "Git" };

export default async function GitSettingsPage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { project } = await loadProjectContext(workspaceId, projectId);
  const g = (await getMessages()).workspacePages.project.git;
  return (
    <>
      <SectionHeader description={g.description} title={g.title} />
      <PageForm>
        <ProjectGitPanel project={project.data} />
      </PageForm>
    </>
  );
}
