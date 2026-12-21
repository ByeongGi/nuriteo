import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";

import { WorkspaceCreateForm } from "@/app/(authenticated)/workspaces/new/organization/_components/workspace-create-form.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.workspaceCreate.title };
}

export default async function NewOrganizationWorkspacePage() {
  const m = (await getMessages()).accountPages.workspaceCreate;
  return (
    <Page>
      <PageHeader
        back={{ href: "/workspaces", label: m.back }}
        description={m.description}
        title={m.title}
      />
      <PageForm><WorkspaceCreateForm /></PageForm>
    </Page>
  );
}
