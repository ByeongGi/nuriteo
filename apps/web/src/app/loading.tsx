import { LoadingShell } from "#src/components/ui/loading-shell.tsx";

export default function Loading() {
  return (
    <main id="main-content" className="mx-auto w-full max-w-[72rem] px-8 py-8 max-[48rem]:px-4 max-[48rem]:py-5" aria-busy="true" aria-live="polite">
      <LoadingShell label="화면을 불러오는 중" showBodyLine />
    </main>
  );
}
