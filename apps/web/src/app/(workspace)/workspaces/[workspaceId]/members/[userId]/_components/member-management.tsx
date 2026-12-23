"use client";

import type { OrganizationMember } from "@nuriteo/api-client";

import { useMemberRoleEditor } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_hooks/use-member-role-editor.ts";
import { useRemoveMember } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_hooks/use-remove-member.ts";
import { memberRoleOptions } from "@/app/(workspace)/workspaces/[workspaceId]/members/_utils/member-role.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

export function MemberRolePanel({
  member,
  organizationId
}: Readonly<{ member: OrganizationMember; organizationId: string }>) {
  const { error, isPending, role, save, setRole, status } = useMemberRoleEditor(member, organizationId);
  const unchanged = role === member.role;
  const w = useMessages().workspacePages;
  const saveLabel = isPending ? w.common.saving : w.memberDetail.saveRole;
  return (
    <Panel description={w.roles.help} title={w.memberDetail.roleSection}>
      <form
        aria-busy={isPending}
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <SelectField
          className="w-64 max-w-full"
          disabled={isPending}
          label={w.memberDetail.workspaceRole}
          options={memberRoleOptions(w)}
          value={role}
          onValueChange={setRole}
        />
        {!unchanged && (
          <Button disabled={isPending} type="submit" variant="primary">
            {saveLabel}
          </Button>
        )}
      </form>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
    </Panel>
  );
}

export function MemberRemovalPanel({
  member,
  organizationId,
  workspaceId
}: Readonly<{
  member: OrganizationMember;
  organizationId: string;
  workspaceId: string;
}>) {
  const { error, isConfirming, isPending, remove, setIsConfirming } = useRemoveMember(
    member,
    organizationId,
    workspaceId
  );
  const w = useMessages().workspacePages;
  return (
    <Panel description={w.memberDetail.removeDescription} title={w.memberDetail.removeTitle} tone="danger">
      {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
      <Button
        className="justify-self-start"
        disabled={isPending}
        variant="danger"
        onClick={() => setIsConfirming(true)}
      >
        {isPending ? w.memberDetail.removing : w.memberDetail.removeMember}
      </Button>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={w.memberDetail.removeMember}
        description={w.memberDetail.removeConfirmDescription}
        open={isConfirming}
        title={formatMessage(w.memberDetail.removeConfirmTitle, { name: member.displayName })}
        onCancel={() => setIsConfirming(false)}
        onConfirm={() => void remove()}
      />
    </Panel>
  );
}
