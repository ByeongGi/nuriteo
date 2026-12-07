import { listAccessTokens } from "@/services/access-tokens/api.ts";

import type { Metadata } from "next";

import { AccessTokenConsole } from "@/app/(authenticated)/account/tokens/_components/token-console.tsx";
import { loadProjectContext } from "@/app/(workspace)/workspaces/[workspaceId]/projects/[projectId]/_utils/project-context.ts";
import { SectionHeader } from "#src/components/ui/section-header.tsx";

export const metadata: Metadata = { title: "프로젝트 토큰" };

export default async function ProjectTokensPage({ params }: { readonly params: Promise<{ projectId: string; workspaceId: string }> }) {
  const { projectId, workspaceId } = await params;
  const { client } = await loadProjectContext(workspaceId, projectId);
  const target = { kind: "project", projectId } as const;
  const tokens = await listAccessTokens(client, target);
  return (
    <>
      <SectionHeader description="CI나 스크립트가 이 프로젝트에만 접근할 때 쓰는 토큰입니다." title="프로젝트 토큰" />
      <AccessTokenConsole embedded initialTokens={tokens.data} target={target} />
    </>
  );
}
