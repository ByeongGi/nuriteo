"use client";

import { useEffect, useMemo, useState } from "react";

import { projectRoleGrantSchema } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/access/_schema/project-role.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useProjectMutation } from "@/projects/_hooks/use-project-mutation.ts";
import { createProjectRoleDirectory, projectRoleLabel, roleValue } from "@/projects/_utils/project-roles.ts";
import { changeDirectProjectRole, grantDirectProjectRole, revokeDirectProjectRole } from "@/services/projects/api.ts";

import type { OrganizationMemberOption } from "@/projects/_utils/project-roles.ts";
import type { DirectProjectRole, ProjectRole } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export interface ProjectAccessInput {
  readonly initialEtag: string;
  readonly initialGrants: readonly DirectProjectRole[];
  readonly members: readonly OrganizationMemberOption[];
  readonly organizationId: string;
  readonly projectId: string;
}

export function useProjectAccess({ initialEtag, initialGrants, members, organizationId, projectId }: ProjectAccessInput) {
  const { error, isPending, mutate, needsReconciliation, reconcile } = useProjectMutation();
  const [etag, setEtag] = useState(initialEtag);
  const [grants, setGrants] = useState(initialGrants);
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const [pendingRevocation, setPendingRevocation] = useState<DirectProjectRole>();
  const [status, setStatus] = useState<string>();
  const directory = useMemo(() => createProjectRoleDirectory(members, grants), [grants, members]);
  const { grantedUserIds, hasUniqueMemberLabel, memberByUserId } = directory;
  const target = { owner: { ownerType: "organization", ownerId: organizationId }, projectId, etag } as const;

  useEffect(() => {
    setEtag(initialEtag);
    setGrants(initialGrants);
    setSelectedMemberId("");
    setStatus(undefined);
  }, [initialEtag, initialGrants]);

  async function addRole(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const role = roleValue(new FormData(event.currentTarget).get("role"));
    const selectedMember = members.find((member) => member.userId === selectedMemberId);
    if (selectedMember === undefined || selectedMember.role === "owner" ||
      !hasUniqueMemberLabel(selectedMember) || grantedUserIds.has(selectedMember.userId)) {
      setSelectedMemberId("");
      return;
    }
    const parsed = projectRoleGrantSchema.safeParse({ userId: selectedMember.userId, role });
    if (!parsed.success) {
      setSelectedMemberId("");
      return;
    }
    setStatus(undefined);
    await mutate("project-role", async () => {
      const result = await grantDirectProjectRole(createBrowserApiClient(), { ...target, userId: parsed.data.userId, role: parsed.data.role }, { csrfToken: readCsrfCredential() });
      const { grant } = result.data;
      if (grant !== null) setGrants((items) => [...items, grant]);
      setSelectedMemberId("");
      setEtag(result.etag);
      setStatus(`${selectedMember.displayName} 님에게 ${projectRoleLabel(parsed.data.role)} 권한을 주었습니다.`);
    });
  }

  async function changeRole(grant: DirectProjectRole, role: ProjectRole) {
    const member = memberByUserId.get(grant.userId);
    if (member === undefined || !hasUniqueMemberLabel(member) || grant.role === role) return;
    setStatus(undefined);
    await mutate("project-role", async () => {
      const result = await changeDirectProjectRole(createBrowserApiClient(), { ...target, userId: grant.userId, role }, { csrfToken: readCsrfCredential() });
      applyGrant(grant.userId, result.data.grant);
      setEtag(result.etag);
      setStatus(`${member.displayName} 님의 권한을 바꾸었습니다: ${projectRoleLabel(role)}`);
    });
  }

  async function revokeRole() {
    const grant = pendingRevocation;
    if (grant === undefined) return;
    setPendingRevocation(undefined);
    setStatus(undefined);
    await mutate("project-role", async () => {
      const result = await revokeDirectProjectRole(createBrowserApiClient(), { ...target, userId: grant.userId }, { csrfToken: readCsrfCredential() });
      applyGrant(grant.userId, result.data.grant);
      setEtag(result.etag);
      setStatus(`${memberByUserId.get(grant.userId)?.displayName ?? "확인할 수 없는 멤버"} 님에게 직접 준 권한을 제거했습니다.`);
    });
  }

  function applyGrant(userId: string, next: DirectProjectRole | null) {
    setGrants((items) => {
      if (next === null) return items.filter((item) => item.userId !== userId);
      return items.map((item) => item.userId === userId ? next : item);
    });
  }

  return {
    ...directory,
    addRole,
    changeRole,
    error,
    grants,
    isPending,
    needsReconciliation,
    pendingRevocation,
    reconcile,
    revokeRole,
    selectedMemberId,
    setPendingRevocation,
    setSelectedMemberId,
    status
  };
}
