"use client";

import Link from "next/link";

import { useAcceptInvitation } from "@/app/(authenticated)/organization-invitations/accept/_hooks/use-accept-invitation.ts";
import { Feedback } from "@/projects/_components/feedback.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { PageHeader } from "@/components/ui/page-header.tsx";
import { Page, PageForm } from "@/components/ui/page.tsx";
import { Panel } from "@/components/ui/panel.tsx";

export function AcceptInvitation() {
  const { error, hasToken, isPending, respond } = useAcceptInvitation();

  return (
    <Page>
      <PageHeader title="워크스페이스 초대" />
      <PageForm>
        {hasToken && (
          <Panel description="수락하면 이 조직의 워크스페이스가 내 목록에 추가됩니다. 거절한 초대는 다시 쓸 수 없습니다." title="공유 워크스페이스에 참여하세요">
            {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
            <div className="flex flex-wrap gap-2">
              <Button disabled={isPending} variant="primary" onClick={() => void respond("accept")}>초대 수락</Button>
              <Button disabled={isPending} onClick={() => void respond("decline")}>거절</Button>
            </div>
          </Panel>
        )}
        {!hasToken && (
          <Panel>
            <EmptyState
              action={<Link className={buttonVariants({ variant: "primary" })} href="/workspaces">내 워크스페이스로 가기</Link>}
              title="초대 링크가 올바르지 않습니다"
            >
              받은 링크 전체를 다시 열어 보세요. 그래도 안 되면 초대한 사람에게 새 링크를 요청하세요.
            </EmptyState>
          </Panel>
        )}
      </PageForm>
    </Page>
  );
}
