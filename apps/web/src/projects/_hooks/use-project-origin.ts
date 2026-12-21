"use client";

import { useEffect, useState } from "react";

import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { projectOriginSummary, type ProjectOriginSummary } from "@/projects/_utils/project-origin.ts";
import { getProjectOrigin } from "@/services/project-sharing/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { ProjectOwner } from "@nuriteo/api-client";

/** Loads where this Project was copied from. Failures stay silent: the origin is optional context. */
export function useProjectOrigin(owner: ProjectOwner, projectId: string): ProjectOriginSummary | undefined {
  const t = useMessages();
  const [summary, setSummary] = useState<ProjectOriginSummary>();
  const { ownerId, ownerType } = owner;

  useEffect(() => {
    const controller = new AbortController();
    const client = createBrowserApiClient();
    const options = { signal: controller.signal };
    void getProjectOrigin(client, { owner: { ownerType, ownerId } as ProjectOwner, projectId }, options)
      .then(async (result) => {
        const origin = result.data.origin;
        if (origin === null) return;
        const workspaces = origin.sourceProject === null
          ? []
          : (await getCurrentWorkspaces(client, options)).data.workspaces;
        if (!controller.signal.aborted) setSummary(projectOriginSummary(origin, workspaces, t));
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [ownerId, ownerType, projectId, t]);

  return summary;
}
