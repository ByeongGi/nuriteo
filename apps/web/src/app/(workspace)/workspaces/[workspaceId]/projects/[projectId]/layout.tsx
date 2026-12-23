import { formatMessage } from "#src/i18n/format.ts";
import { getMessages } from "#src/i18n/server.ts";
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
    return { title: { absolute: (await getMessages()).workspacePages.project.unavailableTitle } };
  }
}

export default async function ProjectLayout({ children, params }: ProjectLayoutProps) {
  const { projectId, workspaceId } = await params;
  const {
    project: { data: project },
    workspace
  } = await loadProjectContext(workspaceId, projectId);
  const workspaceHref = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const base = `${workspaceHref}/projects/${encodeURIComponent(projectId)}`;
  const p = (await getMessages()).workspacePages.project;
  return (
    <Page>
      <PageHeader
        actions={
          project.state === "active" ? (
            <Link className={buttonVariants({ variant: "primary" })} href={`${base}/studio`}>
              {p.openStudio}
            </Link>
          ) : undefined
        }
        back={{ href: workspaceHref, label: p.back }}
        description={
          project.state === "active" ? project.slug : formatMessage(p.archivedDescription, { slug: project.slug })
        }
        title={project.name}
      />
      <PageTabs
        label={p.tabsLabel}
        items={[
          { href: `${base}/settings/general`, label: p.tabs.general },
          { href: `${base}/history`, label: p.tabs.history },
          { href: `${base}/settings/git`, label: "Git" },
          ...(workspace.ownerType === "organization"
            ? [{ href: `${base}/settings/access`, label: p.tabs.access }]
            : []),
          { href: `${base}/settings/share`, label: p.tabs.share },
          { href: `${base}/settings/tokens`, label: p.tabs.tokens },
          { href: `${base}/settings/runtime`, label: p.tabs.runtime },
          { href: `${base}/settings/danger`, label: p.tabs.danger }
        ]}
      />
      {children}
    </Page>
  );
}
