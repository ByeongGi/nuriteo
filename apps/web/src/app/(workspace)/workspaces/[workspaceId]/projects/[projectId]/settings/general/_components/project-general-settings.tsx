"use client";

import type { Project, Workspace } from "@nuriteo/api-client";

import { TechnicalDetails } from "@/app/(workspace)/_components/technical-details.tsx";
import { useProjectGeneralSettings } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/general/_hooks/use-project-general-settings.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { SectionHeader } from "@/components/ui/section-header.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { PROJECT_TEMPLATE_NAMES } from "@/projects/_utils/project-templates.ts";

const dateFormatter = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Seoul" });

export function ProjectGeneralSettings({ initialEtag, initialProject, workspace }: Readonly<{
  initialEtag: string;
  initialProject: Project;
  workspace: Workspace;
}>) {
  const { feedback, isPending, project, rename } = useProjectGeneralSettings(initialEtag, initialProject);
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
          </dl>
        </Panel>
        <TechnicalDetails items={[{ label: "프로젝트 ID", value: project.id }, { label: "저장 버전", value: String(project.version) }]} />
      </PageForm>
    </>
  );
}
