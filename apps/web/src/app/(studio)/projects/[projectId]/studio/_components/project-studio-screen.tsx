"use client";

import type { Project } from "@nuriteo/api-client";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useContext, useState, type ReactNode } from "react";

import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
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
  const t = useMessages();
  return (
    <div className="flex h-full flex-col">
      <header className={barStyles.bar()}>
        {navigation?.back}
        <h1 className={barStyles.title()}>{navigation?.projectName}</h1>
      </header>
      <StudioBootPanel busy title={t.studio.preparing}>
        <p role="status">{t.studio.loadingEditor}</p>
      </StudioBootPanel>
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
  const { commitProject, etag, openCount, project, reopenProject } = useProjectStudioScreen(
    props.project,
    props.projectEtag
  );

  return (
    <ProjectStudioFrame
      project={project}
      userId={props.userId}
      workspaceLabel={props.workspaceLabel}
      workspaceScope={props.workspaceScope}
    >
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

export function ProjectStudioFrame({
  children,
  project,
  userId,
  workspaceLabel,
  workspaceScope
}: Readonly<{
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
  const t = useMessages();

  const navigation = {
    back: (
      <Link
        href={workspaceHref}
        className={barStyles.back()}
        aria-label={formatMessage(t.studio.backToProjects, { workspace: workspaceLabel })}
        title={formatMessage(t.studio.projectsOf, { workspace: workspaceLabel })}
      >
        <StudioIcon name="back" />
      </Link>
    ),
    menuLinks: (
      <>
        <MenuLinkItem
          className={menuLinkClass}
          render={<Link href={historyHref}>{t.studio.versionsAndRecovery}</Link>}
        />
        <MenuLinkItem className={menuLinkClass} render={<Link href={settingsHref}>{t.studio.manageProject}</Link>} />
        <MenuLinkItem
          className={menuLinkClass}
          render={
            <Link href={`${projectBaseHref}/${encodeURIComponent(project.id)}/settings/share`}>
              {t.studio.shareLink}
            </Link>
          }
        />
        <MenuItem onClick={() => setIsDuplicating(true)}>
          <StudioIcon name="copy" />
          <span>{t.studio.duplicateProject}</span>
        </MenuItem>
        {/* A new tab, so leaving for help never puts the local draft at risk. */}
        <MenuLinkItem
          className={menuLinkClass}
          render={
            <a href="/help" rel="noopener" target="_blank">
              {t.studio.help}
            </a>
          }
        />
      </>
    ),
    ...(origin === undefined
      ? {}
      : { origin: <ProjectOriginLabel className="min-w-0 truncate text-xs max-[48rem]:hidden" summary={origin} /> }),
    links: [
      { href: workspaceHref, label: formatMessage(t.studio.projectsOf, { workspace: workspaceLabel }) },
      { href: historyHref, label: t.studio.versionsAndRecovery },
      { href: settingsHref, label: t.studio.manageProject }
    ],
    projectName: project.name,
    restoreLink: (
      <Link
        className={buttonVariants({ className: "mt-3 justify-self-center no-underline", variant: "primary" })}
        href={settingsHref}
      >
        {t.studio.goToManageProject}
      </Link>
    )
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
