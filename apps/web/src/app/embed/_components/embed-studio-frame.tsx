"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import type { ComponentProps } from "react";

import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { useIdleEmbedHost } from "@/embed/_hooks/use-idle-embed-host.ts";

import { MenuLinkItem } from "#src/components/ui/menu.tsx";
import { StudioBootPanel } from "@/projects/studio/_components/studio-boot-panel.tsx";
import { StudioIcon } from "@/projects/studio/_components/studio-icon.tsx";
import { studioBarStyles } from "@/projects/studio/_components/studio-ide-styles.ts";
import { StudioNavigationContext } from "@/projects/studio/_components/studio-navigation.ts";

type ProjectIdeShellProps = ComponentProps<
  typeof import("@/projects/_components/project-ide-shell.tsx").ProjectIdeShell
>;
type EmbedShellProps = ProjectIdeShellProps & { readonly embed: NonNullable<ProjectIdeShellProps["embed"]> };

const barStyles = studioBarStyles();

const ProjectIdeShell = dynamic(
  () => import("@/projects/_components/project-ide-shell.tsx").then((module) => module.ProjectIdeShell),
  { loading: () => <EmbedEditorLoading />, ssr: false }
);

function EmbedEditorLoading() {
  const f = useMessages().embed.frame;
  return (
    <StudioBootPanel busy title={f.preparing}>
      <p role="status">{f.loadingEditor}</p>
    </StudioBootPanel>
  );
}

/** The Studio inside an iframe: the way out opens Nuriteo in a new tab instead of navigating the frame. */
export function EmbedStudioFrame(props: EmbedShellProps) {
  const { embed, project } = props;
  const f = useMessages().embed.frame;
  const isolated = useCrossOriginIsolation();
  useIdleEmbedHost(embed.allowlist, isolated === false);
  const navigation = {
    back: (
      <a
        className={barStyles.back()}
        href={embed.openHref}
        rel="noopener"
        target="_blank"
        aria-label={f.openInNuriteoNewTab}
        title={f.openInNuriteo}
      >
        <StudioIcon name="external" />
      </a>
    ),
    menuLinks: (
      <MenuLinkItem
        className="block content-center pl-[2.125rem] text-foreground no-underline"
        render={
          <a href={embed.openHref} rel="noopener" target="_blank">
            {f.openInNuriteo}
          </a>
        }
      />
    ),
    // Palette links navigate this frame, and other Nuriteo pages refuse to render inside it.
    links: [],
    projectName: project.name,
    restoreLink: null
  };
  if (isolated === false) {
    // The runtime needs SharedArrayBuffer, which a frame gets only inside a cross-origin isolated page.
    return (
      <EmbedMessage
        title={project.name}
        description={f.notIsolated}
        actionHref={embed.openHref}
        actionLabel={f.openInNuriteo}
      />
    );
  }
  if (isolated === undefined) return <StudioBootPanel busy title={f.preparing} />;
  return (
    <main id="main-content" className="h-full min-w-0 overflow-hidden" tabIndex={-1}>
      <StudioNavigationContext value={navigation}>
        <ProjectIdeShell {...props} />
      </StudioNavigationContext>
    </main>
  );
}

/** Undefined until mounted (the server cannot know), then whether this frame is cross-origin isolated. */
function useCrossOriginIsolation(): boolean | undefined {
  const [isolated, setIsolated] = useState<boolean>();
  useEffect(() => setIsolated(globalThis.crossOriginIsolated), []);
  return isolated;
}
