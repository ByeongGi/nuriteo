"use client";

import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";

import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { useIdleEmbedHost } from "@/embed/_hooks/use-idle-embed-host.ts";

/**
 * A GitHub repository in an embed. Opening a repository creates a project in the viewer's
 * workspace, which needs their session and their choice of workspace, so it happens in a new tab
 * on /github/... rather than inside someone else's page.
 */
export function EmbedGithubCard({ allowlist, openHref, repository }: Readonly<{ allowlist: OriginAllowlist; openHref: string; repository: string }>) {
  useIdleEmbedHost(allowlist);
  return (
    <EmbedMessage
      title={repository}
      description="GitHub 저장소를 내 워크스페이스의 새 프로젝트로 열어 브라우저에서 실행합니다. 새 탭에서 열립니다."
      actionHref={openHref}
      actionLabel="NURITEO에서 열기"
    />
  );
}
