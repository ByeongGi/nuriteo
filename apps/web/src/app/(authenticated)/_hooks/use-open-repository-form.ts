"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { createOpenRepositorySchema } from "@/app/(authenticated)/_schema/open-repository.ts";
import { defaultWorkspace, openRepositoryError } from "@/app/(authenticated)/_utils/open-repository.ts";
import type { RepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { openGitRepository } from "@/services/git/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export function useOpenRepositoryForm(route: RepositoryRoute, workspaces: readonly Workspace[]) {
  const t = useMessages();
  const router = useRouter();
  const [selectedScope, setSelectedScope] = useState(defaultWorkspace(workspaces)?.storageScopeId ?? "");
  const [error, setError] = useState<string>();
  const [sessionEnded, setSessionEnded] = useState(false);
  const [pending, setPending] = useState(false);

  async function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const workspace = workspaces.find((item) => item.storageScopeId === selectedScope);
    if (workspace === undefined || pending) return;
    const data = new FormData(event.currentTarget);
    const parsed = createOpenRepositorySchema(t).safeParse({
      slug: String(data.get("slug") ?? ""),
      name: String(data.get("name") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.accountPages.openRepository.errors.invalidInput);
      setSessionEnded(false);
      return;
    }
    setPending(true);
    setError(undefined);
    setSessionEnded(false);
    try {
      const result = await openGitRepository(
        createBrowserApiClient(),
        {
          host: route.host,
          repository: route.repository,
          treePath: route.treePath,
          destinationOwner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
          slug: parsed.data.slug,
          name: parsed.data.name
        },
        { csrfToken: readCsrfCredential() }
      );
      router.push(
        `/workspaces/${encodeURIComponent(result.data.storageScopeId)}/projects/${encodeURIComponent(result.data.projectId)}/studio`
      );
    } catch (cause) {
      setSessionEnded(cause instanceof ApiError && cause.status === 401);
      setError(openRepositoryError(cause, t));
      setPending(false);
    }
  }

  return { error, open, pending, selectedScope, sessionEnded, setSelectedScope };
}
