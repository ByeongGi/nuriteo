import { LoadingShell } from "#src/components/ui/loading-shell.tsx";
import { Page } from "#src/components/ui/page.tsx";

export default function AdminLoading() {
  return <Page aria-busy="true"><LoadingShell label="관리자 화면을 불러오는 중" /></Page>;
}
