"use client";

import type { Project } from "@nuriteo/api-client";

import { useHistoryScreen } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/history/_hooks/use-history-screen.ts";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { ProjectHistoryPanel } from "@/projects/_components/project-history-panel.tsx";

import type { ProjectHistoryState } from "@/projects/_components/project-history-panel.tsx";

export function ProjectHistoryScreen({ initialState, project, projectEtag }: Readonly<{ initialState: ProjectHistoryState; project: Project; projectEtag: string }>) {
  const { currentProject, etag, reloadProject, updateHead } = useHistoryScreen(project, projectEtag);

  return (
    <>
      <SectionHeader description="이름을 붙여 남긴 버전이나 자동으로 저장된 복구 지점으로 되돌립니다." title="버전과 복구" />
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
