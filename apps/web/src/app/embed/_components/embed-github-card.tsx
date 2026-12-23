"use client";

import { useMessages } from "#src/i18n/i18n-provider.tsx";

import type { OriginAllowlist } from "@nuriteo/embed-sdk/protocol";

import { EmbedMessage } from "@/app/embed/_components/embed-message.tsx";
import { useIdleEmbedHost } from "@/embed/_hooks/use-idle-embed-host.ts";

/**
 * A GitHub repository in an embed. Opening a repository creates a project in the viewer's
 * workspace, which needs their session and their choice of workspace, so it happens in a new tab
 * on /github/... rather than inside someone else's page.
 */
export function EmbedGithubCard({
  allowlist,
  openHref,
  repository
}: Readonly<{ allowlist: OriginAllowlist; openHref: string; repository: string }>) {
  useIdleEmbedHost(allowlist);
  const f = useMessages().embed.frame;
  return (
    <EmbedMessage
      title={repository}
      description={f.githubDescription}
      actionHref={openHref}
      actionLabel={f.openInNuriteo}
    />
  );
}
