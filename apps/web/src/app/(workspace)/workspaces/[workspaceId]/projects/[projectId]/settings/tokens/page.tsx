import { getMessages } from "#src/i18n/server.ts";
import { listAccessTokens } from "@/services/access-tokens/api.ts";

import type { Metadata } from "next";

import { AccessTokenConsole } from "@/app/(authenticated)/account/tokens/_components/token-console.tsx";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).workspacePages.project.tabs.tokens };
}

export default async function ProjectTokensPage({
  params
}: {
  readonly params: Promise<{ projectId: string; workspaceId: string }>;
}) {
  const { projectId, workspaceId } = await params;
  const { client } = await loadProjectContext(workspaceId, projectId);
  const target = { kind: "project", projectId } as const;
  const k = (await getMessages()).workspacePages.project.tokens;
  const tokens = await listAccessTokens(client, target);
  return (
    <>
      <SectionHeader description={k.description} title={k.title} />
      <AccessTokenConsole embedded initialTokens={tokens.data} target={target} />
    </>
  );
}
