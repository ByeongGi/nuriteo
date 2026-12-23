import { ApiError } from "@/services/http/api.ts";
import { getProject } from "@/services/projects/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import { notFound, redirect } from "next/navigation";
import { cache } from "react";

import { createServerApiClient } from "#src/lib/api/server-client.ts";

/** The layout, its title, and the open tab load the same project, so one request shares the result. */
export const loadProjectContext = cache(async (workspaceId: string, projectId: string) => {
  const client = await createServerApiClient();
  const workspaces = (await getCurrentWorkspaces(client)).data.workspaces;
  const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
  if (workspace === undefined) redirect("/workspaces");
  try {
    const project = await getProject(client, {
      owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
      projectId
    });
    return { client, project, workspace, workspaces };
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  }
});
