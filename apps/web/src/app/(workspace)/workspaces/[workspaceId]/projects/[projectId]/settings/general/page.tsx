import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";

import { getProjectOrigin } from "@/services/project-sharing/api.ts";
import { projectOriginSummary } from "@/projects/_utils/project-origin.ts";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { ProjectGeneralSettings } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/settings/general/_components/project-general-settings.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.general.title };
}

interface Props {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}

export default async function GeneralSettingsPage({ params }: Props) {
  const { projectId, workspaceId } = await params;
  const { client, project, workspace, workspaces } = await loadProjectContext(workspaceId, projectId);
  // The origin is optional context; an older server or a transient failure must not block settings.
  const origin = await getProjectOrigin(client, {
    owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
    projectId
  })
    .then((result) => result.data.origin)
    .catch(() => null);
  return (
    <ProjectGeneralSettings
      initialEtag={project.etag}
      initialProject={project.data}
      origin={origin === null ? null : projectOriginSummary(origin, workspaces, await getMessages())}
      workspace={workspace}
    />
  );
}
