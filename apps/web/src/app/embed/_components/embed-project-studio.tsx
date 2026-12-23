"use client";

import type { Project } from "@nuriteo/api-client";
import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";

import { useProjectStudioScreen } from "@/app/(studio)/projects/[projectId]/studio/_hooks/use-project-studio-screen.ts";
import { EmbedStudioFrame } from "@/app/embed/_components/embed-studio-frame.tsx";
import type { PreviewOriginConfiguration } from "@/runtime/preview-origin-contract.ts";

interface Props {
  readonly allowlist: OriginAllowlist;
  readonly openHref: string;
  readonly previewConfiguration: PreviewOriginConfiguration;
  readonly project: Project;
  readonly projectEtag: string;
  readonly runtimeAssetRevision?: string;
  readonly workspaceScope: string;
}

/** A project the signed-in viewer can read, in the embedded Studio. Saving works as in the Studio. */
export function EmbedProjectStudio(props: Props) {
  const { commitProject, etag, openCount, project, reopenProject } = useProjectStudioScreen(
    props.project,
    props.projectEtag
  );
  return (
    <EmbedStudioFrame
      key={`${props.workspaceScope}:${project.id}:${project.state}:${openCount}`}
      {...(props.runtimeAssetRevision === undefined ? {} : { assetRevision: props.runtimeAssetRevision })}
      embed={{ allowlist: props.allowlist, openHref: props.openHref, readOnlySource: false }}
      onProjectCommit={commitProject}
      onProjectReload={reopenProject}
      previewConfiguration={props.previewConfiguration}
      project={project}
      projectEtag={etag}
      workspaceScope={props.workspaceScope}
    />
  );
}
