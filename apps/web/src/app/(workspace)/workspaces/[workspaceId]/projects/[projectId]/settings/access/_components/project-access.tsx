"use client";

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
import { PROJECT_ROLE_HELP, PROJECT_ROLE_OPTIONS, directGrantMemberLabel, roleValue } from "@/projects/_utils/project-roles.ts";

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
  const candidates = input.members.filter((member) => member.role !== "owner" && !grantedUserIds.has(member.userId));
  const onlyOwners = input.members.every((member) => member.role === "owner");
  const labelOf = (grant: DirectProjectRole) => directGrantMemberLabel(grant, grants.indexOf(grant), grants, memberByUserId, hasUniqueMemberLabel);

  if (onlyOwners && grants.length === 0) {
    return (
      <Panel>
        <EmptyState action={<Link className={buttonVariants()} href={`${workspaceHref}/members/invite`}>멤버 초대</Link>} title="권한을 따로 줄 멤버가 없습니다">
          지금은 소유자만 있고, 소유자는 이미 모든 프로젝트를 관리할 수 있습니다. 멤버를 초대하면 이 프로젝트의 권한을 정할 수 있습니다.
        </EmptyState>
      </Panel>
    );
  }

  return (
    <>
      {status === undefined ? null : <Feedback tone="success">{status}</Feedback>}
      <ProjectFailure error={error} needsReconciliation={needsReconciliation} onReconcile={reconcile} />
      {candidates.length > 0 && (
        <Panel description={PROJECT_ROLE_HELP} title="멤버에게 권한 주기">
          <form aria-busy={isPending} className="grid items-start gap-3 sm:[&>[data-slot=button]]:mt-[1.5625rem] sm:grid-cols-[minmax(0,1fr)_minmax(8rem,.35fr)_auto]" onSubmit={addRole}>
            <SelectField
              disabled={isPending || !hasAvailableMembers}
              label="워크스페이스 멤버"
              name="userId"
              options={candidates.map((member) => ({ value: member.userId, label: member.displayName, disabled: !hasUniqueMemberLabel(member) }))}
              placeholder="멤버 선택"
              required
              value={selectedMemberId}
              onValueChange={setSelectedMemberId}
            />
            <SelectField defaultValue="read" disabled={isPending || !hasAvailableMembers} label="권한" name="role" options={PROJECT_ROLE_OPTIONS} />
            <Button disabled={isPending || !hasAvailableMembers} type="submit">권한 주기</Button>
          </form>
          {hasAmbiguousMembers && <p className="m-0 text-sm text-muted-foreground">이름이 같은 멤버는 구분할 수 없어 선택할 수 없습니다. 이름을 다르게 바꾼 뒤 다시 시도하거나 팀으로 권한을 주세요.</p>}
        </Panel>
      )}
      {grants.length === 0 ? (
        <Panel><EmptyState title="직접 권한을 받은 멤버가 없습니다">소유자와, 이 프로젝트에 연결된 팀의 팀원은 여기에 없어도 프로젝트를 열 수 있습니다.</EmptyState></Panel>
      ) : (
        <Panel flush title={`직접 권한을 받은 멤버 ${grants.length}명`}>
          <RowList label="직접 권한을 받은 멤버">
            {grants.map((grant) => {
              const member = memberByUserId.get(grant.userId);
              const label = labelOf(grant);
              return (
                <Row
                  end={(
                    <>
                      <SelectField className="min-w-28" disabled={isPending || member === undefined || !hasUniqueMemberLabel(member)} label={`${label} 권한`} labelHidden options={PROJECT_ROLE_OPTIONS} value={grant.role} onValueChange={(role) => void changeRole(grant, roleValue(role))} />
                      <Button aria-label={`${label} 권한 제거`} disabled={isPending} variant="ghost" onClick={() => setPendingRevocation(grant)}>제거</Button>
                    </>
                  )}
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
        여러 명에게 같은 권한을 주려면 <Link className="font-medium text-link underline" href={`${workspaceHref}/teams`}>팀</Link>을 만들어 프로젝트를 연결하세요.
      </p>
      <ConfirmationDialog
        busy={isPending}
        confirmLabel="권한 제거"
        description="직접 준 권한이 바로 사라집니다. 팀으로 받은 권한은 그대로 남습니다."
        open={pendingRevocation !== undefined}
        title={pendingRevocation === undefined ? "권한을 제거할까요?" : `${labelOf(pendingRevocation)} 님의 권한을 제거할까요?`}
        onCancel={() => setPendingRevocation(undefined)}
        onConfirm={() => void revokeRole()}
      />
    </>
  );
}
