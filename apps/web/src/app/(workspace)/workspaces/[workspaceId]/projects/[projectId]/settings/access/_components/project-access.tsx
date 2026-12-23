"use client";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { DirectProjectRole } from "@nuriteo/api-client";
import Link from "next/link";

import { Row, RowList } from "@/app/(workspace)/_components/row-list.tsx";
import { useProjectAccess } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/access/_hooks/use-project-access.ts";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SelectField } from "@/components/ui/field.tsx";
import { Panel } from "@/components/ui/panel.tsx";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { ProjectFailure } from "@/projects/_components/project-failure.tsx";
import {
  directGrantMemberLabel,
  projectRoleHelp,
  projectRoleOptions,
  roleValue
} from "@/projects/_utils/project-roles.ts";

import type { ProjectAccessInput } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/access/_hooks/use-project-access.ts";

export function ProjectAccess({ workspaceId, ...input }: ProjectAccessInput & { readonly workspaceId: string }) {
  const {
    addRole,
    changeRole,
    error,
    grantedUserIds,
    grants,
    hasAmbiguousMembers,
    hasAvailableMembers,
    hasUniqueMemberLabel,
    isPending,
    memberByUserId,
    needsReconciliation,
    pendingRevocation,
    reconcile,
    revokeRole,
    selectedMemberId,
    setPendingRevocation,
    setSelectedMemberId,
    status
  } = useProjectAccess(input);
  const workspaceHref = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const messages = useMessages();
  const w = useMessages().workspacePages;
  const roleOptions = projectRoleOptions(messages);
  const a = useMessages().workspacePages.project.access;
  const candidates = input.members.filter((member) => member.role !== "owner" && !grantedUserIds.has(member.userId));
  const onlyOwners = input.members.every((member) => member.role === "owner");
  const labelOf = (grant: DirectProjectRole) =>
    directGrantMemberLabel(grant, grants.indexOf(grant), grants, memberByUserId, hasUniqueMemberLabel, messages);

  if (onlyOwners && grants.length === 0) {
    return (
      <Panel>
        <EmptyState
          action={
            <Link className={buttonVariants()} href={`${workspaceHref}/members/invite`}>
              {w.common.inviteMember}
            </Link>
          }
          title={a.onlyOwnersTitle}
        >
          {a.onlyOwnersDescription}
        </EmptyState>
      </Panel>
    );
  }

  return (
    <>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <ProjectFailure error={error} needsReconciliation={needsReconciliation} onReconcile={reconcile} />
      {candidates.length > 0 && (
        <Panel description={projectRoleHelp(messages)} title={a.grantTitle}>
          <form
            aria-busy={isPending}
            className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(8rem,.35fr)_auto]"
            onSubmit={addRole}
          >
            <SelectField
              disabled={isPending || !hasAvailableMembers}
              label={w.common.workspaceMember}
              name="userId"
              options={candidates.map((member) => ({
                value: member.userId,
                label: member.displayName,
                disabled: !hasUniqueMemberLabel(member)
              }))}
              placeholder={w.common.selectMember}
              required
              value={selectedMemberId}
              onValueChange={setSelectedMemberId}
            />
            <SelectField
              defaultValue="read"
              disabled={isPending || !hasAvailableMembers}
              label={a.roleLabel}
              name="role"
              options={roleOptions}
            />
            <Button disabled={isPending || !hasAvailableMembers} type="submit">
              {a.grant}
            </Button>
          </form>
          {hasAmbiguousMembers && <p className="m-0 text-sm text-muted-foreground">{a.ambiguousNote}</p>}
        </Panel>
      )}
      {grants.length === 0 ? (
        <Panel>
          <EmptyState title={a.noGrantsTitle}>{a.noGrantsDescription}</EmptyState>
        </Panel>
      ) : (
        <Panel flush title={formatMessage(a.grantsTitle, { count: grants.length })}>
          <RowList label={a.grantsLabel}>
            {grants.map((grant) => {
              const member = memberByUserId.get(grant.userId);
              const label = labelOf(grant);
              return (
                <Row
                  end={
                    <>
                      <SelectField
                        className="min-w-28"
                        disabled={isPending || member === undefined || !hasUniqueMemberLabel(member)}
                        label={formatMessage(a.rowRoleLabel, { name: label })}
                        labelHidden
                        options={roleOptions}
                        value={grant.role}
                        onValueChange={(role) => void changeRole(grant, roleValue(role))}
                      />
                      <Button
                        aria-label={formatMessage(a.rowRemoveLabel, { name: label })}
                        disabled={isPending}
                        variant="ghost"
                        onClick={() => setPendingRevocation(grant)}
                      >
                        {a.remove}
                      </Button>
                    </>
                  }
                  key={grant.userId}
                  name={label}
                  wide
                />
              );
            })}
          </RowList>
        </Panel>
      )}
      <p className="m-0 text-sm text-muted-foreground">
        {a.teamsHintBefore}
        <Link className="font-medium text-link underline" href={`${workspaceHref}/teams`}>
          {a.teamsLink}
        </Link>
        {a.teamsHintAfter}
      </p>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel={a.revoke}
        description={a.revokeDescription}
        open={pendingRevocation !== undefined}
        title={
          pendingRevocation === undefined
            ? a.revokeTitle
            : formatMessage(a.revokeNamedTitle, { name: labelOf(pendingRevocation) })
        }
        onCancel={() => setPendingRevocation(undefined)}
        onConfirm={() => void revokeRole()}
      />
    </>
  );
}
