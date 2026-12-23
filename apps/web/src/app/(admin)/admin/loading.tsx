import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function AdminLoading() {
  const t = await getMessages();
  return (
    <Page aria-busy="true">
      <LoadingShell label={t.admin.shell.loadingScreen} />
    </Page>
  );
}
