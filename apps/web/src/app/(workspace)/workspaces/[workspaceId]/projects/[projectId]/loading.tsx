import { getMessages } from "#src/i18n/server.ts";
import { LoadingShell } from "#src/components/ui/loading-shell.tsx";

export default async function SectionLoading() {
  const w = (await getMessages()).workspacePages;
  return (
    <div aria-busy="true">
      <LoadingShell cardCount={1} label={w.common.loadingContent} />
    </div>
  );
}
