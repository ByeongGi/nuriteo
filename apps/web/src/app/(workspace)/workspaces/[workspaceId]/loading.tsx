import { WorkspacePageLoading } from "#src/app/_components/workspace-page-loading.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function WorkspaceLoading() {
  const t = await getMessages();
  return <WorkspacePageLoading cardCount={1} label={t.shell.loadingWorkspaces} />;
}
