"use client";

import type { Project, ProjectOwner, Workspace } from "@nuriteo/api-client";
import { useState } from "react";

import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import { useProjectGeneralSettings } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/general/_hooks/use-project-general-settings.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { DuplicateProjectDialog } from "@/projects/_components/duplicate-project-dialog.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectOriginLabel } from "@/projects/_components/project-origin-label.tsx";
import type { ProjectOriginSummary } from "@/projects/_utils/project-origin.ts";
import { PROJECT_TEMPLATE_NAMES } from "@/projects/_utils/project-templates.ts";

const dateFormatter = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export function ProjectGeneralSettings({ initialEtag, initialProject, origin, workspace }: Readonly<{
  initialEtag: string;
  initialProject: Project;
  origin: ProjectOriginSummary | null;
  workspace: Workspace;
}>) {
  const { feedback, isPending, project, rename } = useProjectGeneralSettings(initialEtag, initialProject);
  const [isDuplicating, setIsDuplicating] = useState(false);
  const facts = [
    { label: "템플릿", value: PROJECT_TEMPLATE_NAMES[project.templateId] },
    { label: "워크스페이스", value: workspace.displayLabel },
    { label: "만든 날", value: dateFormatter.format(new Date(project.createdAt)) },
    { label: "최근 변경", value: dateFormatter.format(new Date(project.updatedAt)) }
  ];

  const feedbackTone = feedback?.error === true ? "error" : "success";

  return (
    <>
      <SectionHeader title="일반 설정" />
      <PageForm>
        <Panel description={`프로젝트 목록과 Studio에 표시됩니다. 프로젝트 주소(${project.slug})는 바꿀 수 없습니다.`} title="프로젝트 이름">
          <form aria-busy={isPending} className="grid gap-4" onSubmit={rename}>
            <TextField autoComplete="off" defaultValue={project.name} disabled={isPending} key={project.name} label="프로젝트 이름" labelHidden maxLength={200} name="name" required />
            {feedback === undefined ? null : <Feedback tone={feedbackTone}>{feedback.text}</Feedback>}
            <Button className="justify-self-start" disabled={isPending} type="submit">{isPending ? "저장 중…" : "이름 저장"}</Button>
          </form>
        </Panel>
        <Panel title="프로젝트 정보">
          <dl className="m-0 grid gap-4 sm:grid-cols-2">
            {facts.map((fact) => (
              <div className="grid min-w-0 gap-0.5" key={fact.label}>
                <dt className="text-xs text-muted-foreground">{fact.label}</dt>
                <dd className="m-0 break-words text-sm text-foreground">{fact.value}</dd>
              </div>
            ))}
            {origin === null ? null : (
              <div className="grid min-w-0 gap-0.5 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">원본</dt>
                <dd className="m-0 break-words text-sm text-foreground"><ProjectOriginLabel showPrefix={false} summary={origin} /></dd>
              </div>
            )}
          </dl>
        </Panel>
        <Panel description="마지막으로 저장한 파일과 템플릿으로 새 프로젝트를 만듭니다. 멤버, 권한, 토큰, Git 연결은 복사되지 않습니다." title="프로젝트 복제">
          <Button className="justify-self-start" onClick={() => setIsDuplicating(true)} type="button">복제</Button>
        </Panel>
        <DuplicateProjectDialog
          onOpenChange={setIsDuplicating}
          open={isDuplicating}
          returnTo={`/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/${encodeURIComponent(project.id)}/settings/general`}
          source={{ kind: "project", owner: { ownerType: project.ownerType, ownerId: project.ownerId } as ProjectOwner, projectId: project.id }}
          sourceName={project.name}
          sourceSlug={project.slug}
        />
        <TechnicalDetails items={[{ label: "프로젝트 ID", value: project.id }, { label: "저장 버전", value: String(project.version) }]} />
      </PageForm>
    </>
  );
}
