import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { PageForm } from "#src/components/ui/page.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { PROJECT_TEMPLATE_NAMES } from "#src/projects/_utils/project-templates.ts";

export const metadata: Metadata = { title: "프로젝트 실행 환경" };

export default async function RuntimeSettingsPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { project } = await loadProjectContext(workspaceId, projectId);
  const facts = [
    { detail: "프로젝트마다 분리되어 다른 프로젝트의 파일에 접근하지 않습니다.", label: "실행되는 곳", value: "Studio를 연 사람의 브라우저" },
    { detail: "프로젝트를 만들 때 정해지며 바꿀 수 없습니다.", label: "템플릿", value: PROJECT_TEMPLATE_NAMES[project.data.templateId] },
    { detail: "Studio에서 package.json을 고치고 Studio를 다시 시작하면 반영됩니다.", label: "Node.js 버전과 실행 명령", value: "package.json" }
  ];
  return (
    <>
      <SectionHeader description="코드가 어디에서 어떻게 실행되는지 확인합니다. 이 화면에서 바꿀 설정은 없습니다." title="실행 환경" />
      <PageForm>
        <Panel>
          <dl className="m-0 grid gap-5">
            {facts.map((fact) => (
              <div className="grid gap-0.5" key={fact.label}>
                <dt className="text-xs text-muted-foreground">{fact.label}</dt>
                <dd className="m-0 grid gap-0.5 text-sm"><strong className="font-medium text-foreground">{fact.value}</strong><span className="text-muted-foreground">{fact.detail}</span></dd>
              </div>
            ))}
          </dl>
        </Panel>
      </PageForm>
    </>
  );
}
