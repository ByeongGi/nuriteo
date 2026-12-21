import { listProjects } from "@/services/projects/api.ts";
import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { canOfferOwnerActions } from "@/app/(workspace)/_utils/can-offer-owner-actions.ts";
import { ProjectList } from "@/app/(workspace)/workspaces/[workspaceId]/_components/project-list.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).projects.metadataTitle };
}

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
    const t = await getMessages();
    return (
      <EntryUnavailable
        title={t.projects.unavailableTitle}
        description={t.projects.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref={`/workspaces/${encodeURIComponent(workspaceId)}`}
      />
    );
  }
}
