import type { PublicPublishedExample } from "@nuriteo/api-client";
import Link from "next/link";

import { ExamplesGallery } from "#src/app/(public)/examples/_components/examples-gallery.tsx";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { EmptyState } from "#src/components/ui/empty-state.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { Panel } from "#src/components/ui/panel.tsx";

export interface PublicExamplesScreenProps {
  readonly examples: readonly PublicPublishedExample[];
}

export function PublicExamplesScreen({ examples }: PublicExamplesScreenProps) {
  return (
    <Page>
      <PageHeader title="공개 예제" description="로그인하지 않고 둘러보고, 마음에 들면 내 워크스페이스로 복제해 바로 고쳐 쓸 수 있습니다." />
      {examples.length === 0 ? (
        <Panel flush>
          <EmptyState title="아직 공개된 예제가 없습니다" action={<Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/workspaces">내 워크스페이스로 가기</Link>}>
            프로젝트의 버전을 예제로 공개하면 누구나 여기에서 볼 수 있습니다.
          </EmptyState>
        </Panel>
      ) : <ExamplesGallery examples={examples} />}
    </Page>
  );
}
