import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { PageHeader } from "#src/components/ui/page-header.tsx";
import { PageTabs } from "#src/components/ui/page-tabs.tsx";
import { Page } from "#src/components/ui/page.tsx";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";

interface ProjectLayoutProps {
  readonly children: ReactNode;
  readonly params: Promise<{ workspaceId: string; projectId: string }>;
}

export async function generateMetadata({ params }: ProjectLayoutProps): Promise<Metadata> {
  const { projectId, workspaceId } = await params;
  try {
    const { name } = (await loadProjectContext(workspaceId, projectId)).project.data;
    return { title: { default: name, template: `%s · ${name} · NURITEO` } };
  } catch {
    // The layout below meets the same failure and shows the not-found or error screen, which still needs a title.
    return { title: { absolute: "프로젝트를 열 수 없음 · NURITEO" } };
  }
}

export default async function ProjectLayout({ children, params }: ProjectLayoutProps) {
  const { projectId, workspaceId } = await params;
  const { project: { data: project }, workspace } = await loadProjectContext(workspaceId, projectId);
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
          { href: `${base}/settings/share`, label: "공유" },
          { href: `${base}/settings/tokens`, label: "토큰" },
          { href: `${base}/settings/runtime`, label: "실행 환경" },
          { href: `${base}/settings/danger`, label: "보관과 삭제" }
        ]}
      />
      {children}
    </Page>
  );
}
