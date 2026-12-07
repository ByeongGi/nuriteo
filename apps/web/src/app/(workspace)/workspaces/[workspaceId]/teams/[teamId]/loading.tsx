import { LoadingShell } from "#src/components/ui/loading-shell.tsx";

export default function SectionLoading() {
  return <div aria-busy="true"><LoadingShell cardCount={1} label="내용을 불러오는 중" /></div>;
}
