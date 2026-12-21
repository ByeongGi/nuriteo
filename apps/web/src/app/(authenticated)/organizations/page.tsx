import { getCurrentWorkspaces } from "@/services/workspaces/api.ts";

import type { Metadata } from "next";

import { getMessages } from "#src/i18n/server.ts";
import { redirect, unstable_rethrow } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).accountPages.legacy.workspacesTitle };
}

export default async function OrganizationsPage({
  searchParams
}: Readonly<{ searchParams: Promise<{ organization?: string | string[] }> }>) {
  const t = await getMessages();
  try {
    const requested = (await searchParams).organization;
    if (typeof requested !== "string") redirect("/workspaces");

    const collection = await getCurrentWorkspaces(await createServerApiClient());
    const workspace = collection.data.workspaces.find(
      (item) => item.ownerType === "organization" && item.ownerId === requested
    );
    if (workspace === undefined) redirect("/workspaces");

    redirect(`/workspaces/${encodeURIComponent(workspace.storageScopeId)}/members`);
  } catch (error) {
    unstable_rethrow(error);
    if (isExplicitlySignedOut(error)) redirect("/sign-in");
    return (
      <EntryUnavailable
        title={t.accountPages.legacy.workspaceUnavailableTitle}
        description={t.accountPages.legacy.workspaceUnavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/workspaces"
      />
    );
  }
}
