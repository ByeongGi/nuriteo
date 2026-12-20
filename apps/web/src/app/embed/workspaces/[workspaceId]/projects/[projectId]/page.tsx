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
  const studioHref = `/workspaces/${encodeURIComponent(workspaceId)}/projects/${encodeURIComponent(projectId)}/studio`;
  try {
    const client = await createServerApiClient();
    const mfa = await getMfaStatus(client);
    if (mfa.data.restricted) {
      return <EmbedMessage title="2단계 인증이 필요합니다" description="NURITEO에서 2단계 인증을 마친 뒤 이 페이지를 새로고침하세요." actionHref="/mfa" actionLabel="NURITEO 열기" />;
    }
    const workspace = (await getCurrentWorkspaces(client)).data.workspaces.find((item) => item.storageScopeId === workspaceId);
    if (workspace === undefined) return <ProjectUnavailable />;
    const project = await getProject(client, { owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId }, projectId });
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
          title="로그인이 필요합니다"
          description="이 프로젝트는 볼 수 있는 사람에게만 보입니다. 새 탭에서 로그인한 뒤 이 페이지를 새로고침하세요. 다른 사이트에 넣은 임베드에서는 브라우저가 로그인 정보를 보내지 않을 수 있습니다."
          actionHref={signInHref(studioHref)}
          actionLabel="로그인"
        />
      );
    }
    if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return <ProjectUnavailable />;
    return <EmbedMessage title="프로젝트를 열 수 없습니다" description="서버가 잠시 응답하지 않습니다. 잠시 후 새로고침하세요." />;
  }
}

function ProjectUnavailable() {
  return <EmbedMessage title="프로젝트를 찾을 수 없습니다" description="없는 프로젝트이거나 볼 권한이 없습니다." />;
}
