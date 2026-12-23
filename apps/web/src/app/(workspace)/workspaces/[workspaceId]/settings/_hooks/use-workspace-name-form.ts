"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";

import { createWorkspaceNameSchema } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_schema/workspace-name.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { updateOrganization } from "@/services/organizations/api.ts";

import type { FormEvent } from "react";

export function useWorkspaceNameForm(organizationId: string, etag: string) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const w = useMessages().workspacePages;
  const messages = useMessages();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = createWorkspaceNameSchema(w).safeParse({
      displayName: String(new FormData(event.currentTarget).get("displayName") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? w.common.checkInput);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      try {
        await updateOrganization(
          createBrowserApiClient(),
          { organizationId, displayName: parsed.data.displayName, etag },
          { csrfToken: readCsrfCredential() }
        );
        setStatus(w.workspaceSettings.nameSaved);
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-profile", messages));
      }
    });
  }

  return { error, isPending: mutation.isPending, rename, status };
}
