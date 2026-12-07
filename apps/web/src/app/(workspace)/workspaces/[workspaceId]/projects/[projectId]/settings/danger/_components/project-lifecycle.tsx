"use client";

import type { Project } from "@nuriteo/api-client";

import { useProjectLifecycle } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/danger/_hooks/use-project-lifecycle.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectFailure } from "@/projects/_components/project-failure.tsx";

export function ProjectLifecycle({ initialEtag, initialProject, workspaceId }: Readonly<{
  initialEtag: string;
  initialProject: Project;
  workspaceId: string;
}>) {
  const { changeLifecycle, error, isConfirmingDelete, isPending, needsReconciliation, project, reconcile, remove, setIsConfirmingDelete, status } = useProjectLifecycle(initialProject, initialEtag, workspaceId);

  return (
    <PageForm>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <ProjectFailure error={error} needsReconciliation={needsReconciliation} onReconcile={reconcile} />
      {project.state === "active" ? (
        <Panel description="프로젝트 목록에서 숨기고 Studio에서 열 수 없게 합니다. 파일과 기록은 그대로 남고 언제든 복원할 수 있습니다." title="보관">
          <Button className="justify-self-start" disabled={isPending} onClick={() => void changeLifecycle("archive")}>프로젝트 보관</Button>
        </Panel>
      ) : (
        <Panel description="지금은 보관된 상태입니다. 복원하면 프로젝트 목록에 다시 나타나고 Studio에서 열 수 있습니다." title="복원">
          <Button className="justify-self-start" disabled={isPending} onClick={() => void changeLifecycle("restore")}>프로젝트 복원</Button>
        </Panel>
      )}
      <Panel description="파일, 버전, 복구 지점과 권한이 모두 사라지며 되돌릴 수 없습니다. 잠시 쓰지 않을 뿐이라면 보관하세요." title="영구 삭제" tone="danger">
        <Button className="justify-self-start" disabled={isPending} variant="danger" onClick={() => setIsConfirmingDelete(true)}>프로젝트 삭제</Button>
      </Panel>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="프로젝트 삭제"
        description={`${project.name} 프로젝트와 관련 기록을 영구 삭제합니다. 이 작업은 되돌릴 수 없습니다.`}
        open={isConfirmingDelete}
        title="이 프로젝트를 삭제할까요?"
        onCancel={() => setIsConfirmingDelete(false)}
        onConfirm={() => void remove()}
      />
    </PageForm>
  );
}
