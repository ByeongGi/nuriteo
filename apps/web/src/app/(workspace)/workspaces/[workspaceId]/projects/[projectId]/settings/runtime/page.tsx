import type { Metadata } from "next";

import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { ProjectEnvironmentSettings } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/runtime/_components/project-environment.tsx";
import { ApiError } from "@/services/http/api.ts";
import { getProjectEnvironment } from "@/services/projects/api.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageForm } from "#src/components/ui/page.tsx";
import { SectionHeader } from "#src/components/ui/section-header.tsx";
import { Panel } from "#src/components/ui/panel.tsx";
import { PROJECT_TEMPLATE_NAMES } from "#src/projects/_utils/project-templates.ts";

export const metadata: Metadata = { title: "실행 환경" };

export default async function RuntimeSettingsPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { client, project, workspace } = await loadProjectContext(workspaceId, projectId);
  const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId } as const;
  let environment;
  try {
    environment = (await getProjectEnvironment(client, { owner, projectId })).data;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status < 403) throw error;
  }
  const facts = [
    { detail: "프로젝트마다 분리되어 다른 프로젝트의 파일에 접근하지 않습니다.", label: "실행되는 곳", value: "Studio를 연 사람의 브라우저" },
    { detail: "프로젝트를 만들 때 정해지며 바꿀 수 없습니다.", label: "템플릿", value: PROJECT_TEMPLATE_NAMES[project.data.templateId] },
    { detail: "Studio에서 package.json을 고치고 Studio를 다시 시작하면 반영됩니다.", label: "Node.js 버전과 실행 명령", value: "package.json" },
    { detail: "프레임워크가 읽는 .env 파일도 지금처럼 동작합니다. 같은 이름이 양쪽에 있으면 Vite와 Next.js는 여기서 정한 값을 씁니다.", label: "프로젝트의 .env 파일", value: "그대로 사용" }
  ];
  return (
    <>
      <SectionHeader description="코드가 어디에서 어떻게 실행되는지 확인하고, Studio의 터미널과 개발 서버가 받을 환경 변수를 관리합니다." title="실행 환경" />
      <PageForm>
        {environment === undefined ? (
          <Panel title="환경 변수"><EmptyState title="환경 변수를 불러오지 못했습니다">잠시 뒤 다시 열어 보세요. 계속되면 관리자에게 서버의 암호화 키 설정을 확인해 달라고 요청하세요.</EmptyState></Panel>
        ) : (
          <ProjectEnvironmentSettings initial={environment} key={`${project.data.id}:environment`} target={{ owner, projectId }} />
        )}
        <Panel title="실행 정보">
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
