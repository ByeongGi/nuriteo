"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { openRepositorySchema } from "@/app/(authenticated)/_schema/open-repository.ts";
import { defaultWorkspace, OPEN_INPUT_ERROR, openRepositoryError } from "@/app/(authenticated)/_utils/open-repository.ts";
import type { RepositoryRoute } from "@/app/(authenticated)/_utils/repository-route.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { readCsrfCredential } from "@/lib/api/browser-security.ts";
import { openGitRepository } from "@/services/git/api.ts";
import { ApiError } from "@/services/http/api.ts";

import type { Workspace } from "@nuriteo/api-client";
import type { FormEvent } from "react";

export function useOpenRepositoryForm(route: RepositoryRoute, workspaces: readonly Workspace[]) {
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
    const parsed = openRepositorySchema.safeParse({
      slug: String(data.get("slug") ?? ""),
      name: String(data.get("name") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? OPEN_INPUT_ERROR);
      setSessionEnded(false);
      return;
    }
    setPending(true);
    setError(undefined);
    setSessionEnded(false);
    try {
      const result = await openGitRepository(createBrowserApiClient(), {
        host: route.host,
        repository: route.repository,
        treePath: route.treePath,
        destinationOwner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
        slug: parsed.data.slug,
        name: parsed.data.name
      }, { csrfToken: readCsrfCredential() });
      router.push(
        `/workspaces/${encodeURIComponent(result.data.storageScopeId)}/projects/${encodeURIComponent(result.data.projectId)}/studio`
      );
    } catch (cause) {
      setSessionEnded(cause instanceof ApiError && cause.status === 401);
      setError(openRepositoryError(cause));
      setPending(false);
    }
  }

  return { error, open, pending, selectedScope, sessionEnded, setSelectedScope };
}
