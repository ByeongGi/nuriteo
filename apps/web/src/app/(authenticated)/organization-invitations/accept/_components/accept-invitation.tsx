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
import { useMessages } from "@/i18n/i18n-provider.tsx";

export function AcceptInvitation() {
  const m = useMessages().accountPages.invitation;
  const { error, hasToken, isPending, respond } = useAcceptInvitation();

  return (
    <Page>
      <PageHeader title={m.title} />
      <PageForm>
        {hasToken && (
          <Panel description={m.panelDescription} title={m.panelTitle}>
            {error === undefined ? null : <Feedback tone="error">{error}</Feedback>}
            <div className="flex flex-wrap gap-2">
              <Button disabled={isPending} variant="primary" onClick={() => void respond("accept")}>
                {m.accept}
              </Button>
              <Button disabled={isPending} onClick={() => void respond("decline")}>
                {m.decline}
              </Button>
            </div>
          </Panel>
        )}
        {!hasToken && (
          <Panel>
            <EmptyState
              action={
                <Link className={buttonVariants({ variant: "primary" })} href="/workspaces">
                  {m.goToWorkspaces}
                </Link>
              }
              title={m.invalidTitle}
            >
              {m.invalidBody}
            </EmptyState>
          </Panel>
        )}
      </PageForm>
    </Page>
  );
}
