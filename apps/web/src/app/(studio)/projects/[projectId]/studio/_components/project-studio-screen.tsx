"use client";

import type { Project } from "@nuriteo/api-client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useContext, useState, type ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { MenuItem, MenuLinkItem } from "#src/components/ui/menu.tsx";
import { useProjectStudioScreen } from "@/app/(studio)/projects/[projectId]/studio/_hooks/use-project-studio-screen.ts";
import { DuplicateProjectDialog } from "@/projects/_components/duplicate-project-dialog.tsx";
import { ProjectOriginLabel } from "@/projects/_components/project-origin-label.tsx";
import { useProjectOrigin } from "@/projects/_hooks/use-project-origin.ts";
import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { studioBarStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";
import { StudioTourProvider } from "@/projects/studio/_components/studio-tour.tsx";
import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";
import type { VirtualKernelConfiguration } from "@/projects/studio/_components/studio-kernel-terminal.tsx";

const barStyles = studioBarStyles();
const menuLinkClass = "block content-center pl-[2.125rem] text-foreground no-underline";

const ProjectIdeShell = dynamic(
  () => import("@/projects/_components/project-ide-shell.tsx").then((module) => module.ProjectIdeShell),
  { loading: () => <StudioShellFallback />, ssr: false }
);

function StudioShellFallback() {
  const navigation = useContext(StudioNavigationContext);
  return (
    <div className="flex h-full flex-col">
      <header className={barStyles.bar()}>
        {navigation?.back}
        <h1 className={barStyles.title()}>{navigation?.projectName}</h1>
      </header>
      <StudioBootPanel busy title="Studio를 준비하고 있습니다"><p role="status">편집기를 불러오는 중…</p></StudioBootPanel>
    </div>
  );
}

interface Props {
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly project: Project;
  readonly projectEtag: string;
  readonly runtimeAssetRevision?: string;
  readonly userId: string;
  readonly virtualKernel?: VirtualKernelConfiguration;
  readonly workspaceLabel: string;
  readonly workspaceScope: string;
}

export function ProjectStudioScreen(props: Props) {
  const { commitProject, etag, openCount, project, reopenProject } = useProjectStudioScreen(props.project, props.projectEtag);

  return (
    <ProjectStudioFrame project={project} userId={props.userId} workspaceLabel={props.workspaceLabel} workspaceScope={props.workspaceScope}>
      <ProjectIdeShell
        key={`${props.workspaceScope}:${project.id}:${project.state}:${openCount}`}
        {...(props.runtimeAssetRevision === undefined ? {} : { assetRevision: props.runtimeAssetRevision })}
        previewConfiguration={props.previewConfiguration}
        project={project}
        projectEtag={etag}
        onProjectCommit={commitProject}
        onProjectReload={reopenProject}
        realtime
        {...(props.virtualKernel === undefined ? {} : { virtualKernel: props.virtualKernel })}
        workspaceScope={props.workspaceScope}
      />
    </ProjectStudioFrame>
  );
}

export function ProjectStudioFrame({ children, project, userId, workspaceLabel, workspaceScope }: Readonly<{
  children: ReactNode;
  project: Project;
  userId?: string | undefined;
  workspaceLabel: string;
  workspaceScope: string;
}>) {
  const workspaceHref = `/workspaces/${encodeURIComponent(workspaceScope)}`;
  const projectBaseHref = `${workspaceHref}/projects`;
  const settingsHref = `${projectBaseHref}/${encodeURIComponent(project.id)}/settings`;
  const historyHref = `${projectBaseHref}/${encodeURIComponent(project.id)}/history`;
  const owner = { ownerType: project.ownerType, ownerId: project.ownerId } as const;
  const origin = useProjectOrigin(owner, project.id);
  const [isDuplicating, setIsDuplicating] = useState(false);

  const navigation = {
    back: <Link href={workspaceHref} className={barStyles.back()} aria-label={`${workspaceLabel} 프로젝트 목록으로 돌아가기`} title={`${workspaceLabel} 프로젝트 목록`}><StudioIcon name="back" /></Link>,
    menuLinks: (
      <>
        <MenuLinkItem className={menuLinkClass} render={<Link href={historyHref}>버전과 복구</Link>} />
        <MenuLinkItem className={menuLinkClass} render={<Link href={settingsHref}>프로젝트 관리</Link>} />
        <MenuLinkItem className={menuLinkClass} render={<Link href={`${projectBaseHref}/${encodeURIComponent(project.id)}/settings/share`}>공유 링크</Link>} />
        <MenuItem onClick={() => setIsDuplicating(true)}>
          <StudioIcon name="copy" />
          <span>프로젝트 복제</span>
        </MenuItem>
        {/* A new tab, so leaving for help never puts the local draft at risk. */}
        <MenuLinkItem className={menuLinkClass} render={<a href="/help" rel="noopener" target="_blank">도움말</a>} />
      </>
    ),
    ...(origin === undefined ? {} : { origin: <ProjectOriginLabel className="min-w-0 truncate text-xs max-[48rem]:hidden" summary={origin} /> }),
    links: [
      { href: workspaceHref, label: `${workspaceLabel} 프로젝트 목록` },
      { href: historyHref, label: "버전과 복구" },
      { href: settingsHref, label: "프로젝트 관리" }
    ],
    projectName: project.name,
    restoreLink: <Link className={buttonVariants({ className: "mt-3 justify-self-center no-underline", variant: "primary" })} href={settingsHref}>프로젝트 관리로 이동</Link>
  };

  return (
    <main id="main-content" className="h-dvh min-w-0 overflow-hidden bg-background text-foreground" tabIndex={-1}>
      <StudioNavigationContext value={navigation}>
        {userId === undefined ? children : <StudioTourProvider userId={userId}>{children}</StudioTourProvider>}
      </StudioNavigationContext>
      <DuplicateProjectDialog
        onOpenChange={setIsDuplicating}
        open={isDuplicating}
        returnTo={`${projectBaseHref}/${encodeURIComponent(project.id)}/studio`}
        source={{ kind: "project", owner, projectId: project.id }}
        sourceName={project.name}
        sourceSlug={project.slug}
      />
    </main>
  );
}
