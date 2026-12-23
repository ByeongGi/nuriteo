import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { ProjectLifecycle } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/danger/_components/project-lifecycle.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.tabs.danger };
}

export default async function DangerSettingsPage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { project } = await loadProjectContext(workspaceId, projectId);
  const w = (await getMessages()).workspacePages;
  return (
    <>
      <SectionHeader title={w.project.tabs.danger} />
      <ProjectLifecycle initialEtag={project.etag} initialProject={project.data} workspaceId={workspaceId} />
    </>
  );
}
