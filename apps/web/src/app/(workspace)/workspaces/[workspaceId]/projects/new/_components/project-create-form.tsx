"use client";

import type { WorkspacePagesMessages } from "#src/i18n/messages/areas/workspace-pages.ts";
import type { Workspace } from "@nuriteo/api-client";
import Link from "next/link";
import { useState } from "react";

import { NameAndSlugFields } from "@/app/(workspace)/_components/name-and-slug-fields.tsx";
import { useProjectCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_hooks/use-project-create-form.ts";
import type { ProjectSource } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_schema/project-create.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { RadioCardGroup } from "@/components/ui/radio-group.tsx";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectTemplatePicker } from "@/projects/_components/project-template-picker.tsx";
import { ProjectZipImportField } from "@/projects/_components/project-zip-import-field.tsx";

function sourceOptions(c: WorkspacePagesMessages["project"]["create"]) {
  return [
    { description: c.sourceTemplateDescription, label: c.sourceTemplate, value: "template" },
    { description: c.sourceZipDescription, label: c.sourceZip, value: "zip" }
  ] as const satisfies readonly { description: string; label: string; value: ProjectSource }[];
}

export function ProjectCreateForm({
  initialSource = "template",
  virtualKernel,
  workspace
}: Readonly<{ initialSource?: ProjectSource; virtualKernel: boolean; workspace: Workspace }>) {
  const [source, setSource] = useState<ProjectSource>(initialSource);
  const { create, createdHref, error, isPending, needsReconciliation, phase } = useProjectCreateForm(workspace);
  const t = useMessages();
  const c = useMessages().workspacePages.project.create;
  const pendingLabels = { creating: t.workspacePages.common.creating, uploading: c.uploading } as const;
  const listHref = `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  const reconcileAction = needsReconciliation ? (
    <Link className={buttonVariants()} href={listHref}>
      {t.projectCreate.checkInList}
    </Link>
  ) : undefined;
  const recoveryAction =
    createdHref === undefined ? (
      reconcileAction
    ) : (
      <Link className={buttonVariants()} href={createdHref}>
        {c.openCreated}
      </Link>
    );
  return (
    <Panel>
      <form aria-busy={isPending} className="grid gap-5" onSubmit={(event) => void create(event, source)}>
        <NameAndSlugFields
          disabled={isPending}
          nameField="name"
          nameLabel={t.projectCreate.nameLabel}
          namePlaceholder={t.projectCreate.namePlaceholder}
          slugLabel={t.projectCreate.slugLabel}
          slugPlaceholder="customer-portal"
        />
        <RadioCardGroup
          disabled={isPending}
          label={c.sourceLabel}
          layout="columns"
          name="source"
          options={sourceOptions(c)}
          value={source}
          onValueChange={setSource}
        />
        {source === "zip" ? (
          <ProjectZipImportField disabled={isPending} />
        ) : (
          <ProjectTemplatePicker disabled={isPending} virtualKernel={virtualKernel} />
        )}
        {error === undefined ? null : (
          <Feedback action={recoveryAction} tone="error">
            {error}
          </Feedback>
        )}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">
          {isPending ? pendingLabels[phase] : t.projectCreate.submit}
        </Button>
      </form>
    </Panel>
  );
}
