import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { Page } from "#src/components/ui/page.tsx";

interface WorkspacePageLoadingProps {
  readonly cardCount?: number | undefined;
  readonly label: string;
}

export function WorkspacePageLoading({ cardCount = 3, label }: WorkspacePageLoadingProps) {
  return (
    <Page aria-busy="true" aria-live="polite">
      <LoadingShell cardCount={cardCount} label={label} />
    </Page>
  );
}
