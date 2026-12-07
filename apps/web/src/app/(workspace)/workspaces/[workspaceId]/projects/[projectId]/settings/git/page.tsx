import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { PageForm } from "#src/components/ui/page.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { ProjectGitPanel } from "@/projects/_components/project-git-panel.tsx";

export const metadata: Metadata = { title: "프로젝트 Git" };

export default async function GitSettingsPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { project } = await loadProjectContext(workspaceId, projectId);
  return (
    <>
      <SectionHeader description="외부 Git 저장소와 프로젝트 파일을 주고받습니다." title="Git 연결" />
      <PageForm><ProjectGitPanel project={project.data} /></PageForm>
    </>
  );
}
