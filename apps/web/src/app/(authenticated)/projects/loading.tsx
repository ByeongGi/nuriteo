import { WorkspacePageLoading } from "#src/app/_components/workspace-page-loading.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function ProjectsLoading() {
  const t = await getMessages();
  return <WorkspacePageLoading label={t.shell.loadingProjects} />;
}
