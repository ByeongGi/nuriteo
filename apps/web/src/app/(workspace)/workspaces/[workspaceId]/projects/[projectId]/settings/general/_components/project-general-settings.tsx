"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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

export function ProjectGeneralSettings({
  initialEtag,
  initialProject,
  origin,
  workspace
}: Readonly<{
  initialEtag: string;
  initialProject: Project;
  origin: ProjectOriginSummary | null;
  workspace: Workspace;
}>) {
  const { feedback, isPending, project, rename } = useProjectGeneralSettings(initialEtag, initialProject);
  const [isDuplicating, setIsDuplicating] = useState(false);
  const w = useMessages().workspacePages;
  const g = useMessages().workspacePages.project.general;
  const dateFormatter = new Intl.DateTimeFormat(w.common.dateLocale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Seoul"
  });
  const facts = [
    { label: g.template, value: PROJECT_TEMPLATE_NAMES[project.templateId] },
    { label: g.workspace, value: workspace.displayLabel },
    { label: g.createdAt, value: dateFormatter.format(new Date(project.createdAt)) },
    { label: g.updatedAt, value: dateFormatter.format(new Date(project.updatedAt)) }
  ];

  const feedbackTone = feedback?.error === true ? "error" : "success";

  return (
    <>
      <SectionHeader title={g.title} />
      <PageForm>
        <Panel description={formatMessage(g.nameDescription, { slug: project.slug })} title={g.nameTitle}>
          <form aria-busy={isPending} className="grid gap-4" onSubmit={rename}>
            <TextField
              autoComplete="off"
              defaultValue={project.name}
              disabled={isPending}
              key={project.name}
              label={g.nameTitle}
              labelHidden
              maxLength={200}
              name="name"
              required
            />
            {feedback === undefined ? null : <Feedback tone={feedbackTone}>{feedback.text}</Feedback>}
            <Button className="justify-self-start" disabled={isPending} type="submit">
              {isPending ? w.common.saving : w.common.saveName}
            </Button>
          </form>
        </Panel>
        <Panel title={g.infoTitle}>
          <dl className="m-0 grid gap-4 sm:grid-cols-2">
            {facts.map((fact) => (
              <div className="grid min-w-0 gap-0.5" key={fact.label}>
                <dt className="text-xs text-muted-foreground">{fact.label}</dt>
                <dd className="m-0 break-words text-sm text-foreground">{fact.value}</dd>
              </div>
            ))}
            {origin === null ? null : (
              <div className="grid min-w-0 gap-0.5 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">{g.origin}</dt>
                <dd className="m-0 break-words text-sm text-foreground">
                  <ProjectOriginLabel showPrefix={false} summary={origin} />
                </dd>
              </div>
            )}
          </dl>
        </Panel>
        <Panel description={g.duplicateDescription} title={g.duplicateTitle}>
          <Button className="justify-self-start" onClick={() => setIsDuplicating(true)} type="button">
            {g.duplicate}
          </Button>
        </Panel>
        <DuplicateProjectDialog
          onOpenChange={setIsDuplicating}
          open={isDuplicating}
          returnTo={`/workspaces/${encodeURIComponent(workspace.storageScopeId)}/projects/${encodeURIComponent(project.id)}/settings/general`}
          source={{
            kind: "project",
            owner: { ownerType: project.ownerType, ownerId: project.ownerId } as ProjectOwner,
            projectId: project.id
          }}
          sourceName={project.name}
          sourceSlug={project.slug}
        />
        <TechnicalDetails
          items={[
            { label: g.projectId, value: project.id },
            { label: g.storedVersion, value: String(project.version) }
          ]}
        />
      </PageForm>
    </>
  );
}
