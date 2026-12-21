import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { ProjectCreateForm } from "@/app/(workspace)/workspaces/[workspaceId]/projects/new/_components/project-create-form.tsx";
import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { Page, PageForm } from "#src/components/ui/page.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "새 프로젝트" };

export default async function NewProjectPage({ params, searchParams }: Readonly<{
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ source?: string | string[] }>;
}>) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  // Kernel-only templates (Vue, Svelte, vanilla TypeScript, Express) are offered only when the Studio
  // runs on the virtual kernel; the shipped runtime cannot start them.
  // ?source=zip opens the form on the zip import, as the first-project guide links it.
  const initialSource = query.source === "zip" ? "zip" : "template";
  try {
    const workspaces = (await getCurrentWorkspaces(await createServerApiClient())).data.workspaces;
    const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
    if (workspace === undefined) redirect("/workspaces");

    return (
      <Page>
        <PageHeader
          back={{ href: `/workspaces/${encodeURIComponent(workspaceId)}`, label: "프로젝트" }}
          description={`${workspace.displayLabel}에 만들고 바로 Studio를 엽니다.`}
          title="새 프로젝트"
        />
        <PageForm><ProjectCreateForm initialSource={initialSource} virtualKernel={process.env.NURITEO_VIRTUAL_KERNEL === "1"} workspace={workspace} /></PageForm>
      </Page>
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title="프로젝트 생성 화면을 열 수 없습니다"
        description="워크스페이스 정보를 불러오지 못했습니다. 프로젝트는 생성되지 않았습니다."
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}/projects/new`}
      />
    );
  }
}
