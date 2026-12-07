import { LoadingShell } from "#src/components/ui/loading-shell.tsx";

export default function AdminUpdatesLoading() {
  return <div aria-busy="true"><LoadingShell cardCount={2} label="버전 정보를 불러오는 중" /></div>;
}
