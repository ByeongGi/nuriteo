import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { getMessages } from "#src/i18n/server.ts";

export default async function AdminUpdatesLoading() {
  const t = await getMessages();
  return (
    <div aria-busy="true">
      <LoadingShell cardCount={2} label={t.admin.shell.updates.loading} />
    </div>
  );
}
