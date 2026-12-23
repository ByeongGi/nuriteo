import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { Suspense } from "react";

import { AcceptInvitation } from "@/app/(authenticated)/organization-invitations/accept/_components/accept-invitation.tsx";
import { WorkspacePageLoading } from "#src/app/_components/workspace-page-loading.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.invitation.title };
}

export default async function AcceptOrganizationInvitationPage() {
  const t = await getMessages();
  return (
    <Suspense fallback={<WorkspacePageLoading cardCount={1} label={t.accountPages.invitation.loading} />}>
      <AcceptInvitation />
    </Suspense>
  );
}
