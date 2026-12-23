"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createMemberRoleSchema } from "@/app/(workspace)/workspaces/[workspaceId]/members/[userId]/_schema/member-role.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { changeOrganizationMemberRole } from "@/services/organizations/api.ts";

import type { OrganizationMember } from "@nuriteo/api-client";

export function useMemberRoleEditor(member: OrganizationMember, organizationId: string) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const messages = useMessages();
  const [role, setRoleState] = useState<OrganizationMember["role"]>(member.role);
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  function setRole(value: string) {
    setStatus(undefined);
    setRoleState(value === "owner" ? "owner" : "member");
  }

  async function save() {
    const parsed = createMemberRoleSchema(w).safeParse({ role });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      try {
        await changeOrganizationMemberRole(
          createBrowserApiClient(),
          { organizationId, userId: member.userId, role: parsed.data.role },
          { csrfToken: readCsrfCredential() }
        );
        setStatus(w.memberDetail.roleSaved);
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-member", messages));
      }
    });
  }

  return {
    error,
    isPending: mutation.isPending,
    role,
    save,
    setRole,
    status
  };
}
