import type { Metadata } from "next";

import { WorkspaceCreateForm } from "@/app/(authenticated)/workspaces/new/organization/_components/workspace-create-form.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";

export const metadata: Metadata = { title: "공유 워크스페이스 만들기" };

export default function NewOrganizationWorkspacePage() {
  return (
    <Page>
      <PageHeader
        back={{ href: "/workspaces", label: "워크스페이스" }}
        description="함께 일할 사람을 초대하고 프로젝트를 공유하는 공간입니다. 만든 사람이 소유자가 됩니다."
        title="공유 워크스페이스 만들기"
      />
      <PageForm><WorkspaceCreateForm /></PageForm>
    </Page>
  );
}
