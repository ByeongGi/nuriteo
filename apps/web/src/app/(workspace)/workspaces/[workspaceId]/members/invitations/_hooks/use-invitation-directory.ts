"use client";

import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import {
  reissueOrganizationInvitation,
  revokeOrganizationInvitation
} from "@/services/organization-invitations/api.ts";

import type { OrganizationInvitation } from "@nuriteo/api-client";

type InvitationFilter = "all" | "pending";

export function useInvitationDirectory(invitations: readonly OrganizationInvitation[], organizationId: string) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const messages = useMessages();
  const [filter, setFilter] = useState<InvitationFilter>("pending");
  const [oneTimeUrl, setOneTimeUrl] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState<string>();
  const visibleInvitations = useMemo(
    () => invitations.filter((invitation) => filter === "all" || invitation.status === "pending"),
    [filter, invitations]
  );

  async function reissue(invitation: OrganizationInvitation) {
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      setOneTimeUrl(undefined);
      try {
        const result = await reissueOrganizationInvitation(
          createBrowserApiClient(),
          { organizationId, invitationId: invitation.id, role: invitation.proposedRole },
          { csrfToken: readCsrfCredential() }
        );
        if (result.data.delivery === "email_queued") setStatus(w.invitations.reissuedByEmail);
        else setOneTimeUrl(result.data.acceptUrl.consume());
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-invitation-terminal", messages));
      }
    });
  }

  async function revoke(invitation: OrganizationInvitation) {
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      setOneTimeUrl(undefined);
      try {
        await revokeOrganizationInvitation(
          createBrowserApiClient(),
          { organizationId, invitationId: invitation.id },
          { csrfToken: readCsrfCredential() }
        );
        setStatus(w.invitations.revoked);
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-invitation-terminal", messages));
      }
    });
  }

  return {
    error,
    filter,
    isPending: mutation.isPending,
    oneTimeUrl,
    pendingCount: invitations.filter((invitation) => invitation.status === "pending").length,
    reissue,
    revoke,
    setFilter,
    status,
    visibleInvitations
  };
}
