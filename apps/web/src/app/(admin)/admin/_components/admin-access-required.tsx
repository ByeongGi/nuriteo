import Link from "next/link";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";

export function AdminAccessRequired({ description }: { readonly description: string }) {
  return (
    <Page>
      <PageHeader title="관리자 권한이 필요합니다" description={description} />
      <Link className={buttonVariants({ className: "justify-self-start", variant: "primary" })} href="/workspaces">워크스페이스로 돌아가기</Link>
    </Page>
  );
}
