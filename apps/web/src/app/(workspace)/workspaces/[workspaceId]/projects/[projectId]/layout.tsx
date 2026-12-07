import { getProject } from "@/services/projects/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export default async function ProjectLayout({ children, params }: Readonly<{ children: ReactNode; params: Promise<{ workspaceId: string; projectId: string }> }>) {
  const { projectId, workspaceId } = await params;
  const client = await createServerApiClient();
  const workspaces = (await getCurrentWorkspaces(client)).data.workspaces;
  const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
  if (workspace === undefined) redirect("/workspaces");
  const project = (await getProject(client, { owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId }, projectId })).data;
  const workspaceHref = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const base = `${workspaceHref}/projects/${encodeURIComponent(projectId)}`;
  return (
    <Page>
      <PageHeader
        actions={project.state === "active" ? <Link className={buttonVariants({ variant: "primary" })} href={`${base}/studio`}>Studio 열기</Link> : undefined}
        back={{ href: workspaceHref, label: "프로젝트" }}
        description={project.state === "active" ? project.slug : `${project.slug} · 보관됨`}
        title={project.name}
      />
      <PageTabs
        label="프로젝트 관리 메뉴"
        items={[
          { href: `${base}/settings/general`, label: "일반" },
          { href: `${base}/history`, label: "버전과 복구" },
          { href: `${base}/settings/git`, label: "Git" },
          ...(workspace.ownerType === "organization" ? [{ href: `${base}/settings/access`, label: "접근 권한" }] : []),
          { href: `${base}/settings/tokens`, label: "토큰" },
          { href: `${base}/settings/runtime`, label: "실행 환경" },
          { href: `${base}/settings/danger`, label: "보관과 삭제" }
        ]}
      />
      {children}
    </Page>
  );
}
