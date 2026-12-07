import { listProjects } from "@/services/projects/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { canOfferOwnerActions } from "@/app/(workspace)/_utils/can-offer-owner-actions.ts";
import { ProjectList } from "@/app/(workspace)/workspaces/[workspaceId]/_components/project-list.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export const metadata: Metadata = { title: "프로젝트" };

interface WorkspacePageProps {
  readonly params: Promise<{ workspaceId: string }>;
  readonly searchParams: Promise<{ state?: string | string[] }>;
}

export default async function WorkspacePage({ params, searchParams }: WorkspacePageProps) {
  const [{ workspaceId }, query] = await Promise.all([params, searchParams]);
  const state = query.state === "archived" || query.state === "all" ? query.state : "active";

  try {
    const client = await createServerApiClient();
    const workspaces = (await getCurrentWorkspaces(client)).data.workspaces;
    const workspace = workspaces.find((item) => item.storageScopeId === workspaceId);
    if (workspace === undefined) redirect("/workspaces");
    const [collection, canCreate] = await Promise.all([
      listProjects(client, {
        owner: { ownerType: workspace.ownerType, ownerId: workspace.ownerId },
        pageSize: 50,
        state
      }),
      workspace.ownerType === "user" || canOfferOwnerActions(client, workspace.ownerId)
    ]);

    return (
      <ProjectList
        canCreate={canCreate}
        initialCollection={collection.data}
        key={`${workspace.storageScopeId}:${state}`}
        state={state}
        workspace={workspace}
      />
    );
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title="프로젝트를 불러올 수 없습니다"
        description="잠시 후 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}`}
      />
    );
  }
}
