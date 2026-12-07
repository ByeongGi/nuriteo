import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";

export default function StudioLoading() {
  return (
    <main id="main-content" className="flex h-dvh flex-col bg-background text-foreground" aria-busy="true" aria-live="polite">
      <div className="min-h-12 border-b border-border bg-sidebar" aria-hidden="true" />
      <StudioBootPanel busy heading="h1" title="Studio를 준비하고 있습니다"><p>프로젝트를 불러오는 중…</p></StudioBootPanel>
    </main>
  );
}
