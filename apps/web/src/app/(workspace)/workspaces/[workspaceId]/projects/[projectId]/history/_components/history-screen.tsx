"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Project } from "@nuriteo/api-client";

import { useHistoryScreen } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/history/_hooks/use-history-screen.ts";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { ProjectHistoryPanel } from "@/projects/_components/project-history-panel.tsx";

import type { ProjectHistoryState } from "@/projects/_components/project-history-panel.tsx";

export function ProjectHistoryScreen({
  initialState,
  project,
  projectEtag
}: Readonly<{ initialState: ProjectHistoryState; project: Project; projectEtag: string }>) {
  const { currentProject, etag, reloadProject, updateHead } = useHistoryScreen(project, projectEtag);
  const h = useMessages().workspacePages.project.history;

  return (
    <>
      <SectionHeader description={h.description} title={h.title} />
      <ProjectHistoryPanel
        hasLocalDraft={false}
        initialState={initialState}
        project={currentProject}
        projectEtag={etag}
        onProjectCommit={updateHead}
        onReloadProject={reloadProject}
        onResumeRestoredSave={updateHead}
      />
    </>
  );
}
