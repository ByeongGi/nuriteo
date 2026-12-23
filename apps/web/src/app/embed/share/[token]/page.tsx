import { getMessages } from "#src/i18n/server.ts";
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
export async function generateMetadata(): Promise<Metadata> {
  return {
    referrer: "no-referrer",
    robots: { follow: false, index: false },
    title: (await getMessages()).embed.pages.sharedTitle
  };
}
export const dynamic = "force-dynamic";

interface Props {
  readonly params: Promise<{ readonly token: string }>;
}

export default async function EmbedSharedProjectPage({ params }: Props) {
  const { token } = await params;
  if (!isProjectShareToken(token)) notFound();
  const openHref = `/share/${token}`;
  const t = await getMessages();
  const e = t.embed.pages;
  try {
    // Organization-only links resolve only when the frame carries a member's session.
    const { data: project } = await getSharedProject(await createServerApiClient(), { token });
    if (!project.hasContent) return <EmbedMessage title={project.name} description={e.sharedEmpty} />;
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
      return (
        <EmbedMessage
          title={e.signInTitle}
          description={e.sharedSignInDescription}
          actionHref={openHref}
          actionLabel={t.embed.frame.openInNuriteo}
        />
      );
    }
    if (error instanceof ApiError && error.status === 404) {
      return <EmbedMessage title={e.shareUnavailableTitle} description={e.shareUnavailableDescription} />;
    }
    return <EmbedMessage title={e.projectLoadFailedTitle} description={e.serverBusy} />;
  }
}
