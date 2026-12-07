import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { ProjectLifecycle } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/danger/_components/project-lifecycle.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export const metadata: Metadata = { title: "프로젝트 보관과 삭제" };

export default async function DangerSettingsPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { project } = await loadProjectContext(workspaceId, projectId);
  return (
    <>
      <SectionHeader title="보관과 삭제" />
      <ProjectLifecycle initialEtag={project.etag} initialProject={project.data} workspaceId={workspaceId} />
    </>
  );
}
