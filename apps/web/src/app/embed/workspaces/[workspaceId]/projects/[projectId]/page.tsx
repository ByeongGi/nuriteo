import { getMessages } from "#src/i18n/server.ts";
import type { Messages } from "#src/i18n/messages/index.ts";
import type { Metadata } from "next";
import { unstable_rethrow } from "next/navigation";

import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { EmbedProjectStudio } from "@/app/embed/_components/embed-project-studio.tsx";
import { runtimeAssetRevisionProps } from "@/app/embed/_utils/runtime-asset-revision.ts";
import { embedPolicy } from "#src/embed/embed-policy.ts";
import { isExplicitlySignedOut } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { ApiError } from "@/services/http/api.ts";
import { getMfaStatus } from "@/services/mfa/api.ts";
import { getProject } from "@/services/projects/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

export const metadata: Metadata = { title: "Studio" };

interface Props {
  readonly params: Promise<{ readonly projectId: string; readonly workspaceId: string }>;
}

/**
 * A project the signed-in viewer can read, embedded. It never redirects: the pages it would go to
 * refuse to be framed by other sites, so every way out opens a new tab.
 */
export default async function EmbedProjectPage({ params }: Props) {
  const { projectId, workspaceId } = await params;
  const t = await getMessages();
  const e = t.embed.pages;
  const studioHref = `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/studio`;
  try {
    const client = await createServerApiClient();
    const mfa = await getMfaStatus(client);
    if (mfa.data.restricted) {
      return (
        <EmbedMessage
          title={e.mfaTitle}
          description={e.mfaDescription}
          actionHref="/mfa"
          actionLabel={t.embed.frame.openNuriteo}
        />
      );
    }
    const workspace = (await getCurrentWorkspaces(client)).data.workspaces.find(
      (item) => item.storageScopeId === workspaceId
    );
    if (workspace === undefined) return <ProjectUnavailable e={e} />;
    const project = await getProject(client, {
      owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
      projectId
    });
    return (
      <EmbedProjectStudio
        {...runtimeAssetRevisionProps()}
        allowlist={embedPolicy("private").allowlist}
        openHref={studioHref}
        previewConfiguration={previewOriginConfiguration()}
        project={project.data}
        projectEtag={project.etag}
        workspaceScope={workspace.storageScopeId}
      />
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) {
      return (
        <EmbedMessage
          title={e.signInTitle}
          description={e.signInDescription}
          actionHref={signInHref(studioHref)}
          actionLabel={e.signIn}
        />
      );
    }
    if (error instanceof ApiError && (error.status === 403 || error.status === 404))
      return <ProjectUnavailable e={e} />;
    return <EmbedMessage title={e.projectUnavailableTitle} description={e.serverBusy} />;
  }
}

function ProjectUnavailable({ e }: { readonly e: Messages["embed"]["pages"] }) {
  return <EmbedMessage title={e.projectNotFoundTitle} description={e.projectNotFoundDescription} />;
}
