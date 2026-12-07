"use client";

import type { OrganizationMember } from "@nuriteo/api-client";

import { useMemberRoleEditor } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_hooks/use-member-role-editor.ts";
import { useRemoveMember } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_hooks/use-remove-member.ts";
import { MEMBER_ROLE_HELP, MEMBER_ROLE_OPTIONS } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";

export function MemberRolePanel({ member, organizationId }: Readonly<{ member: OrganizationMember; organizationId: string }>) {
  const { error, isPending, role, save, setRole, status } = useMemberRoleEditor(member, organizationId);
  const unchanged = role === member.role;
  const saveLabel = isPending ? "저장 중…" : "역할 저장";
  return (
    <Panel description={MEMBER_ROLE_HELP} title="역할">
      <form
        aria-busy={isPending}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <SelectField className="w-64 max-w-full" disabled={isPending} label="워크스페이스 역할" options={MEMBER_ROLE_OPTIONS} value={role} onValueChange={setRole} />
        {!unchanged && <Button disabled={isPending} type="submit" variant="primary">{saveLabel}</Button>}
      </form>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
    </Panel>
  );
}

export function MemberRemovalPanel({ member, organizationId, workspaceId }: Readonly<{
  member: OrganizationMember;
  organizationId: string;
  workspaceId: string;
}>) {
  const { error, isConfirming, isPending, remove, setIsConfirming } = useRemoveMember(member, organizationId, workspaceId);
  return (
    <Panel
      description="이 워크스페이스와 공유 프로젝트를 더 이상 열 수 없게 됩니다. 다시 참여하려면 새로 초대해야 합니다."
      title="워크스페이스에서 제외"
      tone="danger"
    >
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <Button className="justify-self-start" disabled={isPending} variant="danger" onClick={() => setIsConfirming(true)}>{isPending ? "제외하는 중…" : "멤버 제외"}</Button>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="멤버 제외"
        description="워크스페이스와 공유 프로젝트 접근 권한이 바로 사라집니다. 다시 참여하려면 새 초대가 필요합니다."
        open={isConfirming}
        title={`${member.displayName} 님을 제외할까요?`}
        onCancel={() => setIsConfirming(false)}
        onConfirm={() => void remove()}
      />
    </Panel>
  );
}
