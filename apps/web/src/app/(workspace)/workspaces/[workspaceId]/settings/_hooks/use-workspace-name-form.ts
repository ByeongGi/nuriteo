"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { workspaceNameSchema } from "@/app/(workspace)/workspaces/[workspaceId]/settings/_schema/workspace-name.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { collaborationError, readCsrfCredential } from "@/lib/api/browser-security.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";
import { updateOrganization } from "@/services/organizations/api.ts";

import type { FormEvent } from "react";

export function useWorkspaceNameForm(organizationId: string, etag: string) {
  const mutation = useExclusiveMutation();
  const router = useRouter();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = workspaceNameSchema.safeParse({
      displayName: String(new FormData(event.currentTarget).get("displayName") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "입력값을 확인하세요.");
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      setStatus(undefined);
      try {
        await updateOrganization(createBrowserApiClient(), { organizationId, displayName: parsed.data.displayName, etag }, { csrfToken: readCsrfCredential() });
        setStatus("워크스페이스 이름을 저장했습니다.");
        router.refresh();
      } catch (cause) {
        setError(collaborationError(cause, "organization-profile"));
      }
    });
  }

  return { error, isPending: mutation.isPending, rename, status };
}
