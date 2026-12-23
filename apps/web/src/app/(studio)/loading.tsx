import { getMessages } from "#src/i18n/server.ts";
import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";

export default async function StudioLoading() {
  const t = await getMessages();
  return (
    <main
      id="main-content"
      className="flex h-dvh flex-col bg-background text-foreground"
      aria-busy="true"
      aria-live="polite"
    >
      <div className="min-h-12 border-b border-border bg-sidebar" aria-hidden="true" />
      <StudioBootPanel busy heading="h1" title={t.studio.preparing}>
        <p>{t.studio.loadingProject}</p>
      </StudioBootPanel>
    </main>
  );
}
