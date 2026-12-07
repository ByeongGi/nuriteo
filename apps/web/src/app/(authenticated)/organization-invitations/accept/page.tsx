import type { Metadata } from "next";
import { Suspense } from "react";

import { AcceptInvitation } from "@/app/(authenticated)/organization-invitations/accept/_components/accept-invitation.tsx";
import { WorkspacePageLoading } from "#src/app/_components/workspace-page-loading.tsx";

export const metadata: Metadata = { title: "워크스페이스 초대" };

export default function AcceptOrganizationInvitationPage() {
  return <Suspense fallback={<WorkspacePageLoading cardCount={1} label="워크스페이스 초대를 불러오는 중" />}><AcceptInvitation /></Suspense>;
}
