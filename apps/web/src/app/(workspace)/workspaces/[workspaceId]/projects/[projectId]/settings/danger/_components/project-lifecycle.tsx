"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Project } from "@nuriteo/api-client";

import { useProjectLifecycle } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/danger/_hooks/use-project-lifecycle.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectFailure } from "@/projects/_components/project-failure.tsx";

export function ProjectLifecycle({
  initialEtag,
  initialProject,
  workspaceId
}: Readonly<{
  initialEtag: string;
  initialProject: Project;
  workspaceId: string;
}>) {
  const {
    changeLifecycle,
    error,
    isConfirmingDelete,
    isPending,
    needsReconciliation,
    project,
    reconcile,
    remove,
    setIsConfirmingDelete,
    status
  } = useProjectLifecycle(initialProject, initialEtag, workspaceId);
  const l = useMessages().workspacePages.project.lifecycle;

  return (
    <PageForm>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <ProjectFailure error={error} needsReconciliation={needsReconciliation} onReconcile={reconcile} />
      {project.state === "active" ? (
        <Panel description={l.archiveDescription} title={l.archiveTitle}>
          <Button className="justify-self-start" disabled={isPending} onClick={() => void changeLifecycle("archive")}>
            {l.archive}
          </Button>
        </Panel>
      ) : (
        <Panel description={l.restoreDescription} title={l.restoreTitle}>
          <Button className="justify-self-start" disabled={isPending} onClick={() => void changeLifecycle("restore")}>
            {l.restore}
          </Button>
        </Panel>
      )}
      <Panel description={l.deleteDescription} title={l.deleteTitle} tone="danger">
        <Button
          className="justify-self-start"
          disabled={isPending}
          variant="danger"
          onClick={() => setIsConfirmingDelete(true)}
        >
          {l.delete}
        </Button>
      </Panel>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={l.delete}
        description={formatMessage(l.deleteConfirmDescription, { name: project.name })}
        open={isConfirmingDelete}
        title={l.deleteConfirmTitle}
        onCancel={() => setIsConfirmingDelete(false)}
        onConfirm={() => void remove()}
      />
    </PageForm>
  );
}
