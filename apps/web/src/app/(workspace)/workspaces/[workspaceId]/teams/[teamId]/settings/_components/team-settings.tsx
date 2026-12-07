"use client";

import type { Team } from "@nuriteo/api-client";

import { useTeamDeletion } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/settings/_hooks/use-team-deletion.ts";
import { useTeamSettingsForm } from "@/app/(workspace)/workspaces/[workspaceId]/teams/[teamId]/settings/_hooks/use-team-settings-form.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

interface TeamSettingsProps {
  readonly organizationId: string;
  readonly team: Team;
  readonly teamEtag: string;
}

export function TeamNamePanel({ organizationId, team, teamEtag }: TeamSettingsProps) {
  const { error, handleSubmit, isPending, status } = useTeamSettingsForm(organizationId, team, teamEtag);
  return (
    <Panel description={`팀 주소(${team.slug})는 바꿀 수 없습니다.`} title="팀 이름">
      <form aria-busy={isPending} className="grid gap-4" onSubmit={handleSubmit}>
        <TextField autoComplete="off" defaultValue={team.displayName} disabled={isPending} key={team.displayName} label="이름" maxLength={200} name="displayName" required />
        {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
        {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
        <Button className="justify-self-start" disabled={isPending} type="submit" variant="primary">{isPending ? "저장 중…" : "이름 저장"}</Button>
      </form>
    </Panel>
  );
}

export function TeamDeletionPanel({ organizationId, team, teamEtag, workspaceId }: TeamSettingsProps & { readonly workspaceId: string }) {
  const { error, isConfirming, isPending, remove, setIsConfirming } = useTeamDeletion(organizationId, team, teamEtag, workspaceId);
  return (
    <Panel
      description="팀원 구성과 팀으로 받은 프로젝트 권한이 사라지고 되돌릴 수 없습니다. 프로젝트와 워크스페이스 멤버는 그대로 남습니다."
      title="팀 삭제"
      tone="danger"
    >
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <Button className="justify-self-start" disabled={isPending} variant="danger" onClick={() => setIsConfirming(true)}>{isPending ? "삭제하는 중…" : "팀 삭제"}</Button>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="팀 삭제"
        description="팀원 구성과 팀으로 받은 프로젝트 권한이 바로 사라집니다. 이 작업은 되돌릴 수 없습니다."
        open={isConfirming}
        title={`${team.displayName} 팀을 삭제할까요?`}
        onCancel={() => setIsConfirming(false)}
        onConfirm={() => void remove()}
      />
    </Panel>
  );
}
