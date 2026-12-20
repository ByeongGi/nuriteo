import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { EmbedPublicStudio } from "@/app/embed/_components/embed-public-studio.tsx";
import { runtimeAssetRevisionProps } from "@/app/embed/_utils/runtime-asset-revision.ts";
import { embedPolicy } from "#src/embed/embed-policy.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { previewOriginConfiguration } from "#src/lib/preview/config.ts";
import { ApiError } from "@/services/http/api.ts";
import { getSharedProject, isProjectShareToken } from "@/services/project-sharing/api.ts";

// The URL carries a bearer token, as on /share/[token]: no caching, indexing or referrers.
export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { follow: false, index: false },
  title: "공유된 프로젝트"
};
export const dynamic = "force-dynamic";

interface Props {
  readonly params: Promise<{ readonly token: string }>;
}

export default async function EmbedSharedProjectPage({ params }: Props) {
  const { token } = await params;
  if (!isProjectShareToken(token)) notFound();
  const openHref = `/share/${token}`;
  try {
    // Organization-only links resolve only when the frame carries a member's session.
    const { data: project } = await getSharedProject(await createServerApiClient(), { token });
    if (!project.hasContent) return <EmbedMessage title={project.name} description="아직 저장된 파일이 없습니다." />;
    return (
      <EmbedPublicStudio
        {...runtimeAssetRevisionProps()}
        allowlist={embedPolicy("public").allowlist}
        name={project.name}
        openHref={openHref}
        previewConfiguration={previewOriginConfiguration()}
        source={{ kind: "share", token }}
        version={project.version}
      />
    );
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return <EmbedMessage title="로그인이 필요합니다" description="조직 멤버에게만 공유된 프로젝트입니다. 새 탭에서 열어 로그인하세요." actionHref={openHref} actionLabel="NURITEO에서 열기" />;
    }
    if (error instanceof ApiError && error.status === 404) {
      return <EmbedMessage title="공유 링크를 열 수 없습니다" description="링크가 폐기되었거나 만료되었습니다." />;
    }
    return <EmbedMessage title="프로젝트를 불러오지 못했습니다" description="서버가 잠시 응답하지 않습니다. 잠시 후 새로고침하세요." />;
  }
}
