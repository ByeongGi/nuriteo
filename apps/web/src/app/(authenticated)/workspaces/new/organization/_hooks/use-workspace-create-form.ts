"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createWorkspaceCreateSchema } from "@/app/(authenticated)/workspaces/new/organization/_schema/workspace-create.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { createOrganization } from "@/services/organizations/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { FormEvent } from "react";

export function useWorkspaceCreateForm() {
  const t = useMessages();
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const [error, setError] = useState<string>();

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const parsed = createWorkspaceCreateSchema(t).safeParse({
      slug: String(data.get("slug") ?? ""),
      displayName: String(data.get("displayName") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.accountPages.workspaceCreate.checkInput);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        const created = await createOrganization(createBrowserApiClient(), parsed.data, {
          csrfToken: readCsrfCredential()
        });
        router.replace(await createdWorkspaceHref(created.data.id));
      } catch (cause) {
        setError(collaborationError(cause, "organization-create", t));
      }
    });
  }

  return { create, error, isPending: mutation.isPending };
}

/**
 * The create response names the organization, not its workspace scope. The workspace already exists
 * here, so a failed lookup falls back to the list instead of reporting a failed creation.
 */
async function createdWorkspaceHref(organizationId: string): Promise<string> {
  try {
    const { data } = await getCurrentWorkspaces(createBrowserApiClient());
    const workspace = data.workspaces.find(
      (item) => item.ownerType === "organization" && item.ownerId === organizationId
    );
    return workspace === undefined ? "/workspaces" : `/workspaces/${encodeURIComponent(workspace.storageScopeId)}`;
  } catch {
    return "/workspaces";
  }
}
