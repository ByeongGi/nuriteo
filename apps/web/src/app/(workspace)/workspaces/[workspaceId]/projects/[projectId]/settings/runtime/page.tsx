import { getMessages } from "#src/i18n/server.ts";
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

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.runtime.title };
}

export default async function RuntimeSettingsPage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { client, project, workspace } = await loadProjectContext(workspaceId, projectId);
  const owner = { ownerType: workspace.ownerType, ownerId: workspace.ownerId } as const;
  let environment;
  try {
    environment = (await getProjectEnvironment(client, { owner, projectId })).data;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status < 403) throw error;
  }
  const r = (await getMessages()).workspacePages.project.runtime;
  const environmentTitle = (await getMessages()).workspacePages.project.environment.title;
  const facts = [
    { detail: r.whereDetail, label: r.whereLabel, value: r.whereValue },
    { detail: r.templateDetail, label: r.templateLabel, value: PROJECT_TEMPLATE_NAMES[project.data.templateId] },
    { detail: r.nodeDetail, label: r.nodeLabel, value: "package.json" },
    { detail: r.dotenvDetail, label: r.dotenvLabel, value: r.dotenvValue }
  ];
  return (
    <>
      <SectionHeader description={r.description} title={r.title} />
      <PageForm>
        {environment === undefined ? (
          <Panel title={environmentTitle}>
            <EmptyState title={r.environmentFailedTitle}>{r.environmentFailedDescription}</EmptyState>
          </Panel>
        ) : (
          <ProjectEnvironmentSettings
            initial={environment}
            key={`${project.data.id}:environment`}
            target={{ owner, projectId }}
          />
        )}
        <Panel title={r.infoTitle}>
          <dl className="m-0 grid gap-5">
            {facts.map((fact) => (
              <div className="grid gap-0.5" key={fact.label}>
                <dt className="text-xs text-muted-foreground">{fact.label}</dt>
                <dd className="m-0 grid gap-0.5 text-sm">
                  <strong className="font-medium text-foreground">{fact.value}</strong>
                  <span className="text-muted-foreground">{fact.detail}</span>
                </dd>
              </div>
            ))}
          </dl>
        </Panel>
      </PageForm>
    </>
  );
}
