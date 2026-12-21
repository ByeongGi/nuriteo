import { WorkspacePageLoading } from "#src/app/_components/workspace-page-loading.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function TeamsLoading() {
  const t = await getMessages();
  return <WorkspacePageLoading cardCount={2} label={t.accountPages.legacy.teamsLoading} />;
}
