"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";

import { createInvitationTokenSchema } from "@/app/(authenticated)/organization-invitations/accept/_schema/invitation.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { acceptInvitedOrganization, declineInvitedOrganization } from "@/services/organization-invitations/api.ts";

export function useAcceptInvitation() {
  const t = useMessages();
  const invitationTokenSchema = createInvitationTokenSchema(t);
  const router = useRouter();
  const token = useSearchParams().get("token");
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();

  async function respond(action: "accept" | "decline") {
    const parsed = invitationTokenSchema.safeParse({ token: token ?? "" });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.accountPages.invitation.invalidToken);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const client = createBrowserApiClient();
        const options = { csrfToken: readCsrfCredential() };
        if (action === "accept") await acceptInvitedOrganization(client, parsed.data.token, options);
        else await declineInvitedOrganization(client, parsed.data.token, options);
        router.replace(
          action === "accept"
            ? "/workspaces?joined=1"
            : "/workspaces?invitation=declined"
        );
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-invitation-terminal", t));
      }
    });
  }

  return {
    error,
    hasToken: invitationTokenSchema.safeParse({ token: token ?? "" }).success,
    isPending: mutation.isPending,
    respond
  };
}
